import {
  GIT_EDITOR_DIFF_MAX_FILES,
  GIT_EDITOR_DIFF_MAX_HUNKS_PER_FILE,
} from "@oscharko-dev/keiko-contracts/runtime/git-editor";
import { describe, expect, it } from "vitest";
import { parseGitEditorUnifiedDiff } from "./gitDiffParser.js";

describe("parseGitEditorUnifiedDiff", () => {
  it("parses modified, renamed, and binary files with exact hunk coordinates", () => {
    const parsed = parseGitEditorUnifiedDiff(
      [
        "diff --git a/src/app.ts b/src/app.ts",
        "--- a/src/app.ts",
        "+++ b/src/app.ts",
        "@@ -10,2 +10,3 @@ function run() {",
        " context",
        "-old",
        "+new",
        "+added",
        "diff --git a/src/old name.ts b/src/new name.ts",
        "similarity index 100%",
        "rename from src/old name.ts",
        "rename to src/new name.ts",
        "diff --git a/assets/logo.bin b/assets/logo.bin",
        "Binary files a/assets/logo.bin and b/assets/logo.bin differ",
        "",
      ].join("\n"),
      { scope: "unstaged", selectedRootPrefix: "", processTruncated: false },
    );

    expect(parsed).toMatchObject({ totalFiles: 3, truncated: false });
    expect(parsed.files).toEqual([
      {
        path: "src/app.ts",
        layer: "worktree",
        status: "modified",
        binary: false,
        hunks: [
          {
            header: "@@ -10,2 +10,3 @@ function run() {",
            oldStart: 10,
            oldCount: 2,
            newStart: 10,
            newCount: 3,
            lines: [
              { kind: "ctx", oldLine: 10, newLine: 10, text: "context" },
              { kind: "del", oldLine: 11, newLine: null, text: "old" },
              { kind: "add", oldLine: null, newLine: 11, text: "new" },
              { kind: "add", oldLine: null, newLine: 12, text: "added" },
            ],
            truncated: false,
          },
        ],
        addedLines: 2,
        removedLines: 1,
        truncated: false,
      },
      {
        path: "src/new name.ts",
        oldPath: "src/old name.ts",
        layer: "worktree",
        status: "renamed",
        binary: false,
        hunks: [],
        addedLines: 0,
        removedLines: 0,
        truncated: false,
      },
      {
        path: "assets/logo.bin",
        layer: "worktree",
        status: "modified",
        binary: true,
        hunks: [],
        addedLines: 0,
        removedLines: 0,
        truncated: false,
      },
    ]);
  });

  it("strips the selected-root prefix and parses quoted UTF-8 paths", () => {
    const parsed = parseGitEditorUnifiedDiff(
      [
        'diff --git "a/workspace/src/caf\\303\\251.ts" "b/workspace/src/caf\\303\\251.ts"',
        '--- "a/workspace/src/caf\\303\\251.ts"',
        '+++ "b/workspace/src/caf\\303\\251.ts"',
        "@@ -1 +1 @@",
        "-old",
        "+new",
        "",
      ].join("\n"),
      { scope: "staged", selectedRootPrefix: "workspace", processTruncated: false },
    );

    expect(parsed.files).toMatchObject([
      { path: "src/café.ts", layer: "staged", status: "modified" },
    ]);
  });

  it("keeps a file whose name holds a backslash and refuses one that would climb out", () => {
    const parsed = parseGitEditorUnifiedDiff(
      [
        'diff --git "a/dir/back\\\\slash.js" "b/dir/back\\\\slash.js"',
        '--- "a/dir/back\\\\slash.js"\t',
        '+++ "b/dir/back\\\\slash.js"\t',
        "@@ -1 +1 @@",
        "-old",
        "+new",
        'diff --git "a/dir/..\\\\up.js" "b/dir/..\\\\up.js"',
        '--- "a/dir/..\\\\up.js"\t',
        '+++ "b/dir/..\\\\up.js"\t',
        "@@ -1 +1 @@",
        "-old",
        "+new",
        "",
      ].join("\n"),
      { scope: "staged", selectedRootPrefix: "", processTruncated: false },
    );

    expect(parsed.files.map((file) => file.path)).toEqual(["dir/back\\slash.js"]);
    expect(parsed.truncated).toBe(true);
  });

  it.each([
    ["a tab", "dir/with\\ttab.js", "dir/with\ttab.js"],
    ["a newline", "dir/line\\nbreak.js", "dir/line\nbreak.js"],
    ["a quote", 'dir/say \\"hi\\".js', 'dir/say "hi".js'],
  ])("decodes a quoted path holding %s on a rename and a copy", (_label, spelled, decoded) => {
    const record = (kind: "rename" | "copy"): string =>
      [
        `diff --git "a/old name.js" "b/${spelled}"`,
        "similarity index 90%",
        `${kind} from old name.js`,
        `${kind} to "${spelled}"`,
        "",
      ].join("\n");
    const renamed = parseGitEditorUnifiedDiff(record("rename"), {
      scope: "staged",
      selectedRootPrefix: "",
      processTruncated: false,
    });
    expect(renamed.files).toMatchObject([
      { path: decoded, oldPath: "old name.js", status: "renamed" },
    ]);
    const copied = parseGitEditorUnifiedDiff(record("copy"), {
      scope: "staged",
      selectedRootPrefix: "",
      processTruncated: false,
    });
    expect(copied.files).toMatchObject([{ path: decoded, status: "modified" }]);
  });

  it("drops a file whose name starts like a UNC or extended-length Windows path", () => {
    const section = (spelled: string): string[] => [
      `diff --git "a/${spelled}" "b/${spelled}"`,
      `--- "a/${spelled}"\t`,
      `+++ "b/${spelled}"\t`,
      "@@ -1 +1 @@",
      "-old",
      "+new",
    ];
    const parsed = parseGitEditorUnifiedDiff(
      [...section("\\\\\\\\server\\\\share.js"), ...section("ok.js"), ""].join("\n"),
      { scope: "staged", selectedRootPrefix: "", processTruncated: false },
    );
    expect(parsed.files.map((file) => file.path)).toEqual(["ok.js"]);
    expect(parsed.truncated).toBe(true);
  });

  it("drops a file outside the selected-root prefix while keeping one inside it", () => {
    const parsed = parseGitEditorUnifiedDiff(
      [
        "diff --git a/workspace/src/app.ts b/workspace/src/app.ts",
        "--- a/workspace/src/app.ts",
        "+++ b/workspace/src/app.ts",
        "@@ -1 +1 @@",
        "-old",
        "+new",
        "diff --git a/other/src/util.ts b/other/src/util.ts",
        "--- a/other/src/util.ts",
        "+++ b/other/src/util.ts",
        "@@ -1 +1 @@",
        "-old",
        "+new",
        "",
      ].join("\n"),
      { scope: "unstaged", selectedRootPrefix: "workspace", processTruncated: false },
    );

    expect(parsed.totalFiles).toBe(2);
    expect(parsed.files).toMatchObject([{ path: "src/app.ts", status: "modified" }]);
    expect(parsed.files.some((file) => file.path.includes("other"))).toBe(false);
  });

  it("counts a complete file even when a hunk cannot be displayed", () => {
    const patch =
      "diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1,6000 +1,6000 @@\n" +
      "-old\n".repeat(6000) +
      "+new\n".repeat(6000);
    const parsed = parseGitEditorUnifiedDiff(patch, {
      scope: "unstaged",
      selectedRootPrefix: "",
      processTruncated: false,
    });
    expect(parsed.files).toMatchObject([
      {
        truncated: true,
        hunks: [],
        lineTotals: { addedLines: 6000, removedLines: 6000 },
      },
    ]);
  });

  it("drops incomplete final hunks and marks the file and response truncated", () => {
    const parsed = parseGitEditorUnifiedDiff(
      [
        "diff --git a/src/app.ts b/src/app.ts",
        "--- a/src/app.ts",
        "+++ b/src/app.ts",
        "@@ -1,2 +1,2 @@",
        " first",
        "-old",
        "+new",
      ].join("\n"),
      { scope: "unstaged", selectedRootPrefix: "", processTruncated: true },
    );

    expect(parsed).toMatchObject({ totalFiles: 1, truncated: true });
    expect(parsed.files).toMatchObject([{ hunks: [], truncated: true }]);
  });

  it("fails closed on malformed headers, invalid UTF-8 replacement, and structural caps", () => {
    const malformed = parseGitEditorUnifiedDiff(
      "diff --git a/src/app.ts b/src/app.ts\n@@ malformed @@\n+secret\n",
      { scope: "unstaged", selectedRootPrefix: "", processTruncated: false },
    );
    expect(malformed).toMatchObject({ files: [], totalFiles: 1, truncated: true });

    const invalidUtf8 = parseGitEditorUnifiedDiff(
      "diff --git a/src/\ufffd.ts b/src/\ufffd.ts\nBinary files differ\n",
      { scope: "unstaged", selectedRootPrefix: "", processTruncated: false },
    );
    expect(invalidUtf8).toMatchObject({ files: [], totalFiles: 1, truncated: true });

    const oversizedLines = Array.from({ length: 2_049 }, () => " line");
    const capped = parseGitEditorUnifiedDiff(
      [
        "diff --git a/src/large.ts b/src/large.ts",
        "--- a/src/large.ts",
        "+++ b/src/large.ts",
        "@@ -1,2049 +1,2049 @@",
        ...oversizedLines,
        "",
      ].join("\n"),
      { scope: "unstaged", selectedRootPrefix: "", processTruncated: false },
    );
    expect(capped.files).toMatchObject([{ hunks: [], truncated: true }]);
    expect(capped.truncated).toBe(true);
  });

  // A Latin-1 source file decodes with U+FFFD in its content lines. The file was changed and the
  // diff must say so: it is listed with the unreadable hunk dropped and marked truncated, not
  // removed from the response as if it had not changed.
  it("keeps a file whose hunk content is not valid UTF-8 listed, with the hunk dropped", () => {
    const parsed = parseGitEditorUnifiedDiff(
      [
        "diff --git a/src/legacy.txt b/src/legacy.txt",
        "--- a/src/legacy.txt",
        "+++ b/src/legacy.txt",
        "@@ -1,2 +1,2 @@",
        " Gr\uFFFD\uFFFDe",
        "-alt",
        "+neu",
        "diff --git a/src/clean.txt b/src/clean.txt",
        "--- a/src/clean.txt",
        "+++ b/src/clean.txt",
        "@@ -1 +1 @@",
        "-a",
        "+b",
        "",
      ].join("\n"),
      { scope: "unstaged", selectedRootPrefix: "", processTruncated: false },
    );

    expect(parsed.totalFiles).toBe(2);
    expect(parsed.truncated).toBe(true);
    expect(parsed.files.map((file) => file.path)).toEqual(["src/legacy.txt", "src/clean.txt"]);
    expect(parsed.files[0]).toMatchObject({ hunks: [], addedLines: 0, truncated: true });
    expect(parsed.files[1]).toMatchObject({ addedLines: 1, removedLines: 1, truncated: false });
    expect(JSON.stringify(parsed)).not.toContain("alt");
  });

  it("drops hunks beyond the per-file cap and marks the file truncated", () => {
    const hunkCount = GIT_EDITOR_DIFF_MAX_HUNKS_PER_FILE + 1;
    const hunkLines = Array.from({ length: hunkCount }, (_, index) => {
      const line = index + 1;
      return [`@@ -${String(line)},1 +${String(line)},1 @@`, ` line${String(line)}`];
    }).flat();
    const parsed = parseGitEditorUnifiedDiff(
      [
        "diff --git a/src/many-hunks.ts b/src/many-hunks.ts",
        "--- a/src/many-hunks.ts",
        "+++ b/src/many-hunks.ts",
        ...hunkLines,
        "",
      ].join("\n"),
      { scope: "unstaged", selectedRootPrefix: "", processTruncated: false },
    );

    expect(parsed.files).toHaveLength(1);
    expect(parsed.files[0]?.hunks).toHaveLength(GIT_EDITOR_DIFF_MAX_HUNKS_PER_FILE);
    expect(parsed.files[0]?.truncated).toBe(true);
    expect(parsed.truncated).toBe(true);
  });

  it("drops files beyond the total-files cap but reports the true pre-cap total", () => {
    const fileCount = GIT_EDITOR_DIFF_MAX_FILES + 1;
    const sections = Array.from(
      { length: fileCount },
      (_, index) => `diff --git a/file${String(index)}.ts b/file${String(index)}.ts`,
    );
    const parsed = parseGitEditorUnifiedDiff(sections.join("\n"), {
      scope: "unstaged",
      selectedRootPrefix: "",
      processTruncated: false,
    });

    expect(parsed.files).toHaveLength(GIT_EDITOR_DIFF_MAX_FILES);
    expect(parsed.totalFiles).toBe(fileCount);
    expect(parsed.truncated).toBe(true);
  });
});
