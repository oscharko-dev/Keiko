import { describe, expect, it } from "vitest";
import type {
  CodingSafeActivityTool,
  CodingSafeActivityToolOutput,
} from "@oscharko-dev/keiko-contracts";

import {
  changesetFiles,
  completeDiffText,
  fileChangeStats,
  isFileChangeTool,
  toolArgumentLabels,
  toolArgumentSubject,
} from "./codingWorkbenchToolSubject";

const AT = "2026-12-12T07:00:00.000Z";
const DIFF = [
  "Index: src/a.ts",
  "===================================================================",
  "--- src/a.ts",
  "+++ src/a.ts",
  "@@ -1,3 +1,4 @@",
  " keep",
  "-old",
  "+new",
  "+added",
  " keep",
].join("\n");

function call(
  tool: string,
  presentation: CodingSafeActivityTool["presentation"] = {},
): CodingSafeActivityTool {
  return { callId: "c1", tool, state: "succeeded", occurredAt: AT, presentation };
}

// The server writes arguments exactly so (codingSafeActivityToolDetail.ts `toolInput`).
function withInput(
  tool: string,
  input: Record<string, unknown>,
  truncated = false,
): CodingSafeActivityTool {
  return call(tool, { input: { text: JSON.stringify(input, null, 2), truncated } });
}

function output(
  head: string,
  extra: Partial<{ tail: string; hidden: number; cut: boolean }> = {},
): CodingSafeActivityToolOutput {
  return {
    head,
    tail: extra.tail ?? "",
    lineCount: head.split("\n").length,
    hiddenLineCount: extra.hidden ?? 0,
    truncated: extra.cut ?? false,
  };
}

describe("toolArgumentSubject", () => {
  it("names the file, pattern or address each native tool worked on", () => {
    expect(toolArgumentSubject(withInput("read", { filePath: "src/a.ts", offset: 3 }))).toBe(
      "src/a.ts",
    );
    expect(toolArgumentSubject(withInput("edit", { filePath: "src/a.ts", oldString: "x" }))).toBe(
      "src/a.ts",
    );
    expect(toolArgumentSubject(withInput("grep", { pattern: 'fmt\\("', path: "src" }))).toBe(
      'fmt\\("',
    );
    expect(toolArgumentSubject(withInput("glob", { pattern: "**/*.test.ts" }))).toBe(
      "**/*.test.ts",
    );
    expect(toolArgumentSubject(withInput("list", { path: "src" }))).toBe("src");
    expect(toolArgumentSubject(withInput("webfetch", { url: "https://example.test/a" }))).toBe(
      "https://example.test/a",
    );
    expect(toolArgumentSubject(withInput("websearch", { query: "vitest each" }))).toBe(
      "vitest each",
    );
  });

  it("keeps the last segments of an absolute path, the part a reader needs", () => {
    expect(
      toolArgumentSubject(withInput("read", { filePath: "/Users/dev/work/repo/src/ui/Row.tsx" })),
    ).toBe("…/src/ui/Row.tsx");
    expect(toolArgumentSubject(withInput("read", { filePath: "C:\\work\\repo\\src\\a.ts" }))).toBe(
      "…/repo/src/a.ts",
    );
    expect(toolArgumentSubject(withInput("read", { filePath: "/repo/a.ts" }))).toBe("/repo/a.ts");
  });

  it("names nothing it cannot read for certain", () => {
    // An unknown tool, no arguments, cut arguments, a nested key, a non-string or blank value.
    expect(toolArgumentSubject(withInput("mcp_lookup", { path: "src" }))).toBeUndefined();
    expect(toolArgumentSubject(call("read"))).toBeUndefined();
    // Cut arguments with no whole line before the cut name nothing.
    expect(
      toolArgumentSubject(
        call("read", { input: { text: '{ "filePath": "src/a', truncated: true } }),
      ),
    ).toBeUndefined();
    expect(toolArgumentSubject(withInput("read", { options: { filePath: "x" } }))).toBeUndefined();
    expect(toolArgumentSubject(withInput("read", { filePath: 7 }))).toBeUndefined();
    expect(toolArgumentSubject(withInput("read", { filePath: "  " }))).toBeUndefined();
    expect(
      toolArgumentSubject(call("read", { input: { text: "not json", truncated: false } })),
    ).toBeUndefined();
    // A key inherited from Object is no tool.
    expect(toolArgumentSubject(withInput("constructor", { path: "src" }))).toBeUndefined();
  });

  it("still names the file of a long edit whose arguments the feed cut", () => {
    const text = JSON.stringify({ filePath: "src/a.ts", oldString: "x".repeat(50) }, null, 2);
    const cut = { text: text.slice(0, text.length - 20), truncated: true };
    expect(toolArgumentSubject(call("edit", { input: cut }))).toBe("src/a.ts");
    // The cut last line is never read, even when it looks like the named argument.
    const tail = { text: '{\n  "x": 1,\n  "filePath": "src/a', truncated: true };
    expect(toolArgumentSubject(call("edit", { input: tail }))).toBeUndefined();
  });

  it("names the files a Keiko edit touches, only when the feed carries the whole call", () => {
    const edit = (...files: string[]): Record<string, unknown> => ({
      changeset: {
        // A model text that looks like an argument stays inside its own string.
        edits: files.map((file) => ({ file, oldString: '\n "file": "x.ts"', newString: "b" })),
        files: files.map((file) => ({ file, expectedContentHash: "0" })),
        selectedFiles: files,
      },
    });
    const one = withInput("keiko_changeset_edit", edit("src/a.ts"));
    expect(changesetFiles(one)).toEqual(["src/a.ts"]);
    expect(toolArgumentSubject(one)).toBe("src/a.ts");
    const two = withInput("keiko_changeset_edit", edit("src/a.ts", "src/b.ts"));
    expect(changesetFiles(two)).toEqual(["src/a.ts", "src/b.ts"]);
    expect(toolArgumentSubject(two)).toBeUndefined();
    expect(changesetFiles(withInput("keiko_changeset_edit", edit("src/a.ts"), true))).toEqual([]);
    expect(changesetFiles(withInput("read", { file: "src/a.ts" }))).toEqual([]);
    expect(changesetFiles(call("keiko_changeset_edit"))).toEqual([]);
  });

  it("reads an escaped value as the model wrote it", () => {
    expect(toolArgumentSubject(withInput("grep", { pattern: 'a"b\\c\u00e4\n' }))).toBe('a"b\\cä');
  });
});

describe("file changes", () => {
  it("treats only the native file-change tools as file changes", () => {
    expect(["edit", "write", "patch"].every((tool) => isFileChangeTool(call(tool)))).toBe(true);
    expect(isFileChangeTool(call("read"))).toBe(false);
    expect(isFileChangeTool(call("keiko_changeset_edit"))).toBe(false);
  });

  it("shows the diff view only when the feed carries the whole diff", () => {
    expect(completeDiffText(call("edit", { output: output(DIFF) }))).toBe(DIFF);
    for (const shown of [
      output(DIFF, { hidden: 4, tail: " keep" }),
      output(DIFF, { tail: " keep" }),
      output(DIFF, { cut: true }),
    ]) {
      expect(completeDiffText(call("edit", { output: shown }))).toBeUndefined();
    }
  });

  it("takes the line counts the server counted on the whole diff", () => {
    const counted = call("edit", { addedLineCount: 41, removedLineCount: 40 });
    expect(fileChangeStats(counted)).toEqual({ added: 41, removed: 40 });
    expect(fileChangeStats(call("edit", { output: output(DIFF) }))).toBeUndefined();
  });

  it("shows no diff for a confirmation sentence or another tool's output", () => {
    expect(completeDiffText(call("edit", { output: output("Edit applied.") }))).toBeUndefined();
    // "@@" inside ordinary text is no hunk header.
    expect(
      completeDiffText(call("edit", { output: output("note @@ here\n+a\n-b") })),
    ).toBeUndefined();
    expect(completeDiffText(call("read", { output: output(DIFF) }))).toBeUndefined();
    expect(fileChangeStats(call("edit"))).toBeUndefined();
  });
});

describe("toolArgumentLabels", () => {
  // The timeline draws a file's icon beside a subject only where the argument is a path.
  it.each([
    ["a file", "read", { filePath: "src/a.ts" }, true],
    ["a pattern", "grep", { pattern: "a.ts" }, undefined],
  ])("marks %s", (_what, tool, input, isPath) => {
    expect(toolArgumentLabels(withInput(tool, input))?.isPath).toBe(isPath);
  });
});
