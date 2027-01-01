import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  plantDirectoryRedirect,
  plantSymlinkOrSkip,
} from "../../../tests/support/symlink-fixture.js";
import { sha256Hex } from "@oscharko-dev/keiko-security";
import { GOVERNED_PATCH_MAX_BYTES } from "@oscharko-dev/keiko-contracts/runtime/tools";
import {
  applyPatch,
  inspectPatch,
  projectValidatedPatch,
  renderDryRun,
  type PatchInspection,
  type PatchInspectionFile,
  type PatchLineBreakMarkers,
  validatePatch,
  type ApplyDeps,
} from "./patch.js";
import {
  CommandCancelledError,
  PatchApplyDisabledError,
  PatchApplyError,
  PatchValidationError,
} from "./errors.js";
import { createDiffOfBytes, makeWorkspace, recordingWriter } from "./_support.js";
import { createContainedNodeWorkspaceWriter, type WorkspaceWriter } from "./writer.js";
import type { WorkspaceFs, WorkspaceInfo } from "@oscharko-dev/keiko-workspace";
import { nodeWorkspaceFs } from "@oscharko-dev/keiko-workspace/internal/fs";

let root: string;
let info: WorkspaceInfo;

beforeEach(() => {
  ({ root, info } = makeWorkspace());
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function write(rel: string, body: string): void {
  const abs = join(root, rel);
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(abs, body, "utf8");
}

function read(rel: string): string {
  return readFileSync(join(root, rel), "utf8");
}

function liveSignal(): AbortSignal {
  return new AbortController().signal;
}

// A modify diff turning "one\ntwo\n" into "one\nTWO\n".
const MODIFY_DIFF = "--- a/src/x.txt\n+++ b/src/x.txt\n@@ -1,2 +1,2 @@\n one\n-two\n+TWO\n";
const CREATE_DIFF = "--- /dev/null\n+++ b/src/new.txt\n@@ -0,0 +1,1 @@\n+created\n";
const DELETE_DIFF = "--- a/src/old.txt\n+++ /dev/null\n@@ -1,1 +0,0 @@\n-old\n";
const SOURCE_FILE_MAX_BYTES = 1_000_000;
const SOURCE_TOTAL_MAX_BYTES = 4_000_000;

// A test file whose string literal spells a backslash, an "n" and dashes (a table header), and a diff
// that keeps that line as context: the shape keiko-tools' guard against a model-collapsed diff also
// matches, though no line break was escaped here (#3876 review).
const TABLE_FILE = 'const header = "Name  Amount\\n----  ------\\n";\nconst total = 1;\n';
const TABLE_DIFF = [
  "--- a/tests/table.test.js",
  "+++ b/tests/table.test.js",
  "@@ -1,2 +1,2 @@",
  ' const header = "Name  Amount\\n----  ------\\n";',
  "-const total = 1;",
  "+const total = 2;",
  "",
].join("\n");
const TABLE_RESULT = 'const header = "Name  Amount\\n----  ------\\n";\nconst total = 2;\n';

function modifyFirstLineDiff(path: string, before = "old", after = "new"): string {
  return `--- a/${path}\n+++ b/${path}\n@@ -1,1 +1,1 @@\n-${before}\n+${after}\n`;
}

function sourceWithByteLength(bytes: number): string {
  const prefix = "old\n";
  return `${prefix}${"x".repeat(bytes - Buffer.byteLength(prefix, "utf8"))}`;
}

function withFs(overrides: Partial<WorkspaceFs>): WorkspaceFs {
  return { ...nodeWorkspaceFs, ...overrides };
}

function requiredInspectionFile(inspection: PatchInspection, path: string): PatchInspectionFile {
  const file = inspection.files?.find((candidate) => candidate.change.path === path);
  if (file === undefined) throw new Error("expected inspected patch file");
  return file;
}

function requiredSourceVersion(
  file: PatchInspectionFile,
): NonNullable<PatchInspectionFile["sourceVersion"]> {
  if (file.sourceVersion === undefined) throw new Error("expected inspected source version");
  return file.sourceVersion;
}

describe("inspectPatch", () => {
  it("returns one coherent safe snapshot per distinct create, modify, and delete source", () => {
    write("src/x.txt", "one\ntwo\n");
    write("src/old.txt", "old\n");
    const reads: string[] = [];
    const fs = withFs({
      readFileUtf8: (absolutePath): string => {
        reads.push(absolutePath);
        return nodeWorkspaceFs.readFileUtf8(absolutePath);
      },
    });

    const inspection = inspectPatch(info, MODIFY_DIFF + CREATE_DIFF + DELETE_DIFF, { fs });
    const modified = requiredInspectionFile(inspection, "src/x.txt");
    const created = requiredInspectionFile(inspection, "src/new.txt");
    const deleted = requiredInspectionFile(inspection, "src/old.txt");
    const modifiedVersion = requiredSourceVersion(modified);

    expect(inspection.validation.ok).toBe(true);
    expect(reads).toEqual([join(root, "src/x.txt"), join(root, "src/old.txt")]);
    expect(modified.original).toBe("one\ntwo\n");
    expect(modified.outcome).toEqual({ content: "one\nTWO\n", conflicts: [] });
    expect(modified.sourceContentHash).toBe(sha256Hex("one\ntwo\n"));
    expect(modifiedVersion).toMatchObject({
      sizeBytes: 8,
      contentHash: sha256Hex("one\ntwo\n"),
    });
    expect(modifiedVersion.modifiedAt).toBe(nodeWorkspaceFs.stat(join(root, "src/x.txt")).mtimeMs);
    expect(created).toMatchObject({
      original: undefined,
      outcome: { content: "created\n", conflicts: [] },
      sourceContentHash: sha256Hex(""),
    });
    expect(created.sourceVersion).toBeUndefined();
    expect(deleted.original).toBe("old\n");
    expect(deleted.outcome).toEqual({ content: null, conflicts: [] });
  });

  it("reads a duplicated source path only once", () => {
    write("src/x.txt", "one\ntwo\n");
    const reads: string[] = [];
    const fs = withFs({
      readFileUtf8: (absolutePath): string => {
        reads.push(absolutePath);
        return nodeWorkspaceFs.readFileUtf8(absolutePath);
      },
    });

    const inspection = inspectPatch(info, MODIFY_DIFF + MODIFY_DIFF, { fs });

    expect(inspection.files).toHaveLength(2);
    expect(reads).toEqual([join(root, "src/x.txt")]);
  });

  it("returns no source snapshots for denied and oversized sources without reading them", () => {
    const oversizedPath = "src/oversized.txt";
    write(oversizedPath, sourceWithByteLength(SOURCE_FILE_MAX_BYTES + 1));
    const reads: string[] = [];
    const fs = withFs({
      readFileUtf8: (absolutePath): string => {
        reads.push(absolutePath);
        return nodeWorkspaceFs.readFileUtf8(absolutePath);
      },
    });

    const denied = inspectPatch(info, modifyFirstLineDiff(".env"), { fs });
    const oversized = inspectPatch(info, modifyFirstLineDiff(oversizedPath), { fs });

    expect(denied.files).toBeNull();
    expect(denied.validation.reasons[0]?.code).toBe("path-denied");
    expect(oversized.files).toBeNull();
    expect(oversized.validation.reasons[0]?.code).toBe("size-limit");
    expect(reads).toEqual([]);
  });

  it("does not let a successful inspection bypass fresh apply validation", () => {
    write("src/x.txt", "one\ntwo\n");
    expect(inspectPatch(info, MODIFY_DIFF).validation.ok).toBe(true);
    write("src/x.txt", "one\nsix\n");

    expect(() =>
      applyPatch(info, MODIFY_DIFF, { applyEnabled: true, signal: liveSignal() }),
    ).toThrow(PatchValidationError);
    expect(read("src/x.txt")).toBe("one\nsix\n");
  });
});

describe("validatePatch — rejections", () => {
  it.each([
    {
      title: "rejects an out-of-workspace target path",
      diff: "--- a/../../etc/passwd\n+++ b/../../etc/passwd\n@@ -1,1 +1,1 @@\n-x\n+y\n",
      code: "path-unsafe",
    },
    {
      title: "rejects a denied target path (.env)",
      diff: "--- /dev/null\n+++ b/.env\n@@ -0,0 +1,1 @@\n+SECRET=1\n",
      code: "path-denied",
    },
    {
      title: "rejects a git binary patch",
      diff: "--- a/x\n+++ b/x\nGIT binary patch\nliteral 0\n",
      code: "binary",
    },
    {
      title: "returns malformed for an unparseable hunk header",
      diff: "--- a/x\n+++ b/x\n@@ this is not a hunk header @@\n+y\n",
      code: "malformed",
    },
  ])("$title", ({ diff, code }) => {
    const v = validatePatch(info, diff);
    expect(v.ok).toBe(false);
    expect(v.reasons.map((r) => r.code)).toContain(code);
  });

  it("rejects an oversized diff", () => {
    const v = validatePatch(info, CREATE_DIFF, {
      limits: { maxPatchBytes: 5, maxChangedLines: 9, maxFilesChanged: 9 },
    });
    expect(v.ok).toBe(false);
    expect(v.reasons.map((r) => r.code)).toContain("size-limit");
  });

  // #4110: the tool host default is the one shared governed patch cap, and the boundary is exact.
  it("accepts a patch of exactly the governed cap under the default limits (#4110)", () => {
    const validation = validatePatch(
      info,
      createDiffOfBytes("src/big.txt", GOVERNED_PATCH_MAX_BYTES),
    );
    expect(validation.reasons).toEqual([]);
    expect(validation.ok).toBe(true);
    expect(validation.totalBytes).toBe(GOVERNED_PATCH_MAX_BYTES);
  });

  it("refuses a patch one byte over the governed cap with a size-limit reason (#4110)", () => {
    const validation = validatePatch(
      info,
      createDiffOfBytes("src/big.txt", GOVERNED_PATCH_MAX_BYTES + 1),
    );
    expect(validation.ok).toBe(false);
    expect(validation.reasons.map((reason) => reason.code)).toEqual(["size-limit"]);
  });

  it("applies a patch of exactly the governed cap under the default limits (#4110)", () => {
    const diff = createDiffOfBytes("src/big.txt", GOVERNED_PATCH_MAX_BYTES);
    const result = applyPatch(info, diff, { applyEnabled: true, signal: liveSignal() });
    expect(result.created).toEqual(["src/big.txt"]);
    expect(existsSync(join(root, "src/big.txt"))).toBe(true);
  });

  it("rejects too many changed lines", () => {
    const v = validatePatch(info, CREATE_DIFF, {
      limits: { maxPatchBytes: 9_999, maxChangedLines: 0, maxFilesChanged: 9 },
    });
    expect(v.ok).toBe(false);
    expect(v.reasons.map((r) => r.code)).toContain("line-limit");
  });

  it("rejects too many files changed", () => {
    const diff = CREATE_DIFF + "--- /dev/null\n+++ b/src/two.txt\n@@ -0,0 +1,1 @@\n+x\n";
    const v = validatePatch(info, diff, {
      limits: { maxPatchBytes: 9_999, maxChangedLines: 99, maxFilesChanged: 1 },
    });
    expect(v.ok).toBe(false);
    expect(v.reasons.map((r) => r.code)).toContain("file-limit");
  });

  it("accepts source files exactly at the per-file and aggregate byte caps", () => {
    const paths = ["src/a.txt", "src/b.txt", "src/c.txt", "src/d.txt"];
    for (const path of paths) {
      write(path, sourceWithByteLength(SOURCE_FILE_MAX_BYTES));
    }

    const validation = validatePatch(info, paths.map((path) => modifyFirstLineDiff(path)).join(""));

    expect(SOURCE_FILE_MAX_BYTES * paths.length).toBe(SOURCE_TOTAL_MAX_BYTES);
    expect(validation.ok).toBe(true);
    expect(validation.reasons).toEqual([]);
  });

  it("rejects a source file one byte over the per-file cap before reading it", () => {
    const path = "src/x.txt";
    const reads: string[] = [];
    write(path, sourceWithByteLength(SOURCE_FILE_MAX_BYTES + 1));
    const fs = withFs({
      readFileUtf8: (absolutePath: string): string => {
        reads.push(absolutePath);
        return nodeWorkspaceFs.readFileUtf8(absolutePath);
      },
    });

    const validation = validatePatch(info, modifyFirstLineDiff(path), { fs });

    expect(validation.ok).toBe(false);
    expect(validation.reasons).toEqual([
      {
        code: "size-limit",
        message: "source file exceeds the per-file byte limit",
        path,
      },
    ]);
    expect(reads).toEqual([]);
  });

  it("rejects aggregate source bytes one byte over the cap before the excess read", () => {
    const cappedPaths = ["src/a.txt", "src/b.txt", "src/c.txt", "src/d.txt"];
    const excessPath = "src/e.txt";
    const reads: string[] = [];
    for (const path of cappedPaths) {
      write(path, sourceWithByteLength(SOURCE_FILE_MAX_BYTES));
    }
    write(excessPath, "x");
    const fs = withFs({
      readFileUtf8: (absolutePath: string): string => {
        reads.push(absolutePath);
        return nodeWorkspaceFs.readFileUtf8(absolutePath);
      },
    });
    const diff = [
      ...cappedPaths.map((path) => modifyFirstLineDiff(path)),
      modifyFirstLineDiff(excessPath, "x", "y"),
    ].join("");

    const validation = validatePatch(info, diff, { fs });

    expect(validation.ok).toBe(false);
    expect(validation.reasons).toEqual([
      {
        code: "size-limit",
        message: "source files exceed the aggregate byte limit",
        path: excessPath,
      },
    ]);
    expect(reads).not.toContain(join(root, excessPath));
  });

  it("rejects a non-regular source without reading it", () => {
    const path = "src/x.txt";
    const target = join(root, path);
    let reads = 0;
    write(path, "old\n");
    const fs = withFs({
      stat: (absolutePath) =>
        absolutePath === target
          ? { size: 4, isFile: false, isDirectory: true, isSymbolicLink: false, hardLinkCount: 1 }
          : nodeWorkspaceFs.stat(absolutePath),
      readFileUtf8: (absolutePath: string): string => {
        reads += 1;
        return nodeWorkspaceFs.readFileUtf8(absolutePath);
      },
    });

    const validation = validatePatch(info, modifyFirstLineDiff(path), { fs });

    expect(validation.ok).toBe(false);
    expect(validation.reasons).toEqual([
      { code: "path-denied", message: "source target is not a regular file", path },
    ]);
    expect(reads).toBe(0);
  });

  it("rejects a source that grows after stat with a fixed content-free result", () => {
    const path = "src/x.txt";
    const target = join(root, path);
    write(path, "old\nWORKSPACE_ONLY_SECRET");
    const fs = withFs({
      stat: (absolutePath) => {
        const stat = nodeWorkspaceFs.stat(absolutePath);
        return absolutePath === target ? { ...stat, size: stat.size - 1 } : stat;
      },
    });

    const validation = validatePatch(info, modifyFirstLineDiff(path), { fs });

    expect(validation.ok).toBe(false);
    expect(validation.reasons).toEqual([
      { code: "path-denied", message: "source file changed during validation", path },
    ]);
    expect(JSON.stringify(validation)).not.toContain(root);
    expect(JSON.stringify(validation)).not.toContain("WORKSPACE_ONLY_SECRET");
  });

  it("rejects a source that shrinks after stat with the same fixed rejection", () => {
    const path = "src/x.txt";
    const target = join(root, path);
    write(path, "old\nWORKSPACE_ONLY_SECRET");
    const fs = withFs({
      readFileUtf8: (absolutePath: string): string =>
        absolutePath === target ? "old\n" : nodeWorkspaceFs.readFileUtf8(absolutePath),
    });

    const validation = validatePatch(info, modifyFirstLineDiff(path), { fs });

    expect(validation.ok).toBe(false);
    expect(validation.reasons).toEqual([
      { code: "path-denied", message: "source file changed during validation", path },
    ]);
    expect(JSON.stringify(validation)).not.toContain(root);
    expect(JSON.stringify(validation)).not.toContain("WORKSPACE_ONLY_SECRET");
  });

  it("redacts stat and read failures behind fixed source rejection messages", () => {
    const path = "src/x.txt";
    const target = join(root, path);
    write(path, "old\n");
    const statFailure = validatePatch(info, modifyFirstLineDiff(path), {
      fs: withFs({
        stat: (absolutePath) => {
          if (absolutePath === target) throw new Error(`STAT_SECRET ${absolutePath}`);
          return nodeWorkspaceFs.stat(absolutePath);
        },
      }),
    });
    const readFailure = validatePatch(info, modifyFirstLineDiff(path), {
      fs: withFs({
        readFileUtf8: (absolutePath: string): string => {
          throw new Error(`READ_SECRET ${absolutePath}`);
        },
      }),
    });

    expect(statFailure.reasons).toEqual([
      { code: "path-denied", message: "source file could not be inspected safely", path },
    ]);
    expect(readFailure.reasons).toEqual([
      { code: "path-denied", message: "source file could not be read safely", path },
    ]);
    expect(JSON.stringify([statFailure, readFailure])).not.toContain(root);
    expect(JSON.stringify([statFailure, readFailure])).not.toContain("SECRET");
  });

  it("reports a context-mismatch conflict", () => {
    write("src/x.txt", "DIFFERENT\ncontent\n");
    const v = validatePatch(info, MODIFY_DIFF);
    expect(v.ok).toBe(false);
    expect(v.conflicts).toHaveLength(1);
    expect(v.conflicts[0]?.path).toBe("src/x.txt");
  });

  it("reports a conflict for creating an existing file", () => {
    write("src/new.txt", "already here\n");
    const v = validatePatch(info, CREATE_DIFF);
    expect(v.ok).toBe(false);
    expect(v.conflicts[0]?.reason).toContain("already exists");
  });

  it("rejects non-diff text that does not change any file", () => {
    const v = validatePatch(info, "// no unified diff here");
    expect(v.ok).toBe(false);
    expect(v.files).toHaveLength(0);
    expect(v.reasons.map((r) => r.code)).toContain("malformed");
  });

  it("rejects escaped newline artifacts inside diff body lines", () => {
    const diff =
      "--- /dev/null\n+++ b/tests/x.test.js\n@@\n+it('x', () => {\\n+  expect(1).toBe(1);\\n+});\n";
    const v = validatePatch(info, diff);
    expect(v.ok).toBe(false);
    expect(v.reasons.map((r) => r.code)).toContain("malformed");
    expect(v.reasons[0]?.message).toContain("escaped newline");
  });

  // #3876 review: Keiko renders some diffs itself, from the bytes of a governed file read, so a body
  // line carries file text verbatim and a literal backslash-n in it is two characters of that text,
  // not a model collapsing diff lines into one. The caller that rendered the diff says so; the guard
  // above stays the default for every other diff.
  it("applies a diff whose body carries literal backslash-n text byte for byte when the caller rendered it", () => {
    write("tests/table.test.js", TABLE_FILE);

    const v = validatePatch(info, TABLE_DIFF, { lineBreakMarkers: "verbatim" });
    const result = applyPatch(info, TABLE_DIFF, {
      applyEnabled: true,
      signal: liveSignal(),
      lineBreakMarkers: "verbatim",
    });

    expect(v.ok).toBe(true);
    expect(v.reasons).toEqual([]);
    expect(result.changedFiles).toEqual(["tests/table.test.js"]);
    expect(read("tests/table.test.js")).toBe(TABLE_RESULT);
  });

  it("still rejects that same diff, as malformed, without the caller's provenance", () => {
    write("tests/table.test.js", TABLE_FILE);

    const byDefault = validatePatch(info, TABLE_DIFF);
    const explicit = validatePatch(info, TABLE_DIFF, { lineBreakMarkers: "reject" });
    // The option is a closed vocabulary: a value the engine does not know (an untyped caller, a
    // value read from JSON) reads as the default, never as the provenance only "verbatim" states.
    const unknown = validatePatch(info, TABLE_DIFF, {
      lineBreakMarkers: "lenient" as unknown as PatchLineBreakMarkers,
    });

    for (const v of [byDefault, explicit, unknown]) {
      expect(v.ok).toBe(false);
      expect(v.reasons.map((r) => r.code)).toContain("malformed");
      expect(v.reasons[0]?.message).toContain("escaped newline");
    }
    expect(() =>
      applyPatch(info, TABLE_DIFF, { applyEnabled: true, signal: liveSignal() }),
    ).toThrow(PatchValidationError);
    expect(() =>
      applyPatch(info, TABLE_DIFF, {
        applyEnabled: true,
        signal: liveSignal(),
        lineBreakMarkers: "lenient" as unknown as PatchLineBreakMarkers,
      }),
    ).toThrow(PatchValidationError);
    expect(read("tests/table.test.js")).toBe(TABLE_FILE);
  });

  it("accepts a valid modify against matching content", () => {
    write("src/x.txt", "one\ntwo\n");
    const v = validatePatch(info, MODIFY_DIFF);
    expect(v.ok).toBe(true);
    expect(v.reasons).toHaveLength(0);
    expect(v.conflicts).toHaveLength(0);
  });

  it("normalizes an LLM shorthand create hunk before validation", () => {
    const diff =
      '--- /dev/null\n+++ b/tests/generated.test.js\n@@\n+import { it } from "vitest";\n+it("runs", () => {});\n';
    const v = validatePatch(info, diff);
    expect(v.ok).toBe(true);
    expect(v.normalizedDiff).toContain("@@ -0,0 +1,2 @@");
    expect(v.files[0]?.path).toBe("tests/generated.test.js");
    expect(v.files[0]?.addedLines).toBe(2);
  });

  it("normalizes a create-only modify diff for a missing file", () => {
    const diff =
      '--- a/tests/generated.test.js\n+++ b/tests/generated.test.js\n@@ -0,0 +1,1 @@\n+it("runs", () => {});\n';
    const v = validatePatch(info, diff);
    expect(v.ok).toBe(true);
    expect(v.files[0]?.kind).toBe("create");
    expect(v.normalizedDiff).toContain("--- /dev/null");
  });

  // #3873 review: a present EMPTY file has exactly one anchor for a pure insertion, its start, so
  // the engine fills it; a file with any content, even a single blank line, has none and the same
  // insertion stays refused there instead of landing at line 1.
  it("anchors a pure insertion into a present empty file at the file's start", () => {
    write("pkg/__init__.py", "");
    const diff = "--- a/pkg/__init__.py\n+++ b/pkg/__init__.py\n@@ -0,0 +1,1 @@\n+export {};\n";

    const v = validatePatch(info, diff);
    const result = applyPatch(info, diff, { applyEnabled: true, signal: liveSignal() });

    expect(v.ok).toBe(true);
    expect(v.files[0]?.kind).toBe("modify");
    expect(v.normalizedDiff).toContain("@@ -1,0 +1,1 @@");
    expect(result.changedFiles).toEqual(["pkg/__init__.py"]);
    expect(read("pkg/__init__.py")).toBe("export {};\n");
  });

  it.each([
    ["content", "one\n"],
    ["a single blank line", "\n"],
  ])("keeps a pure insertion into a present file with %s refused as unanchored", (_, body) => {
    write("src/x.txt", body);
    const diff = "--- a/src/x.txt\n+++ b/src/x.txt\n@@ -0,0 +1,1 @@\n+zero\n";

    const v = validatePatch(info, diff);

    expect(v.ok).toBe(false);
    expect(v.reasons).toEqual([
      { code: "malformed", message: "modify hunk has no unique anchor", path: "src/x.txt" },
    ]);
    expect(() => applyPatch(info, diff, { applyEnabled: true, signal: liveSignal() })).toThrow();
    expect(read("src/x.txt")).toBe(body);
  });

  it("normalizes stale hunk counts but still requires matching context", () => {
    write("src/x.txt", "one\ntwo\n");
    const diff = "--- a/src/x.txt\n+++ b/src/x.txt\n@@ -1,99 +1,99 @@\n one\n-two\n+TWO\n";
    const v = validatePatch(info, diff);
    expect(v.ok).toBe(true);
    expect(v.normalizedDiff).toContain("@@ -1,2 +1,2 @@");
  });

  it("normalizes LLM blank context lines inside hunks", () => {
    write("src/x.txt", "one\n\ntwo\n");
    const diff =
      "--- a/src/x.txt\n+++ b/src/x.txt\n@@ -1,3 +1,4 @@ context\n one\n\n two\n+three\n";
    const v = validatePatch(info, diff);
    expect(v.ok).toBe(true);
    expect(v.normalizedDiff).toContain(" one\n \n two");
    expect(v.normalizedDiff).toContain("@@ -1,3 +1,4 @@");
  });

  it("anchors an LLM shorthand modify hunk by exact unique preimage", () => {
    write("src/x.txt", "header\none\ntwo\nfooter\n");
    const diff = "--- a/src/x.txt\n+++ b/src/x.txt\n@@\n one\n-two\n+TWO\n";
    const v = validatePatch(info, diff);
    expect(v.ok).toBe(true);
    expect(v.normalizedDiff).toContain("@@ -2,2 +2,2 @@");
    expect(v.conflicts).toHaveLength(0);
  });

  it("re-anchors a stale modify hunk by exact unique preimage", () => {
    write("src/x.txt", "header\none\ntwo\nfooter\n");
    const diff = "--- a/src/x.txt\n+++ b/src/x.txt\n@@ -50,2 +50,2 @@ stale\n one\n-two\n+TWO\n";
    const v = validatePatch(info, diff);
    expect(v.ok).toBe(true);
    expect(v.normalizedDiff).toContain("@@ -2,2 +2,2 @@");
    expect(v.conflicts).toHaveLength(0);
  });

  it("keeps an ambiguous shorthand modify hunk rejected", () => {
    write("src/x.txt", "one\ntwo\none\ntwo\n");
    const diff = "--- a/src/x.txt\n+++ b/src/x.txt\n@@\n one\n-two\n+TWO\n";
    const v = validatePatch(info, diff);
    expect(v.ok).toBe(false);
    expect(v.reasons[0]?.code).toBe("malformed");
    expect(v.reasons[0]?.message).toContain("no unique anchor");
  });

  it("does not normalize already valid hunks that contain header-like body lines", () => {
    write("doc.md", "context\n-- removed dashes\n");
    const diff =
      "--- a/doc.md\n" +
      "+++ b/doc.md\n" +
      "@@ -1,2 +1,2 @@\n" +
      " context\n" +
      "--- removed dashes\n" +
      "+++ added dashes\n";
    const v = validatePatch(info, diff);
    expect(v.ok).toBe(true);
    expect(v.normalizedDiff).toBeUndefined();
  });

  // The directory symlink is skipped with a reason on a Windows host without symlink privilege; the
  // directory redirect is a junction there (a directory symlink elsewhere), so the alias boundary
  // is still exercised on every host.
  it.for([{ link: "directory symlink" }, { link: "directory redirect" }] as const)(
    "rejects an in-workspace symlink alias before it can rewrite the real target ($link)",
    ({ link }, context) => {
      write("src/add.ts", "export const add = () => 1;\n");
      if (link === "directory symlink") {
        plantSymlinkOrSkip(context, join(root, "src"), join(root, "tests"), "dir");
      } else {
        plantDirectoryRedirect(join(root, "src"), join(root, "tests"));
      }
      const diff =
        "--- a/tests/add.ts\n+++ b/tests/add.ts\n@@ -1,1 +1,2 @@\n export const add = () => 1;\n+export const injected = true;\n";
      const validation = validatePatch(info, diff);
      expect(validation.ok).toBe(false);
      expect(validation.reasons.map((reason) => reason.code)).toContain("path-denied");
      expect(JSON.stringify(validation)).not.toContain(root);
      expect(() => applyPatch(info, diff, { applyEnabled: true, signal: liveSignal() })).toThrow(
        PatchValidationError,
      );
      expect(read("src/add.ts")).toBe("export const add = () => 1;\n");
    },
  );

  it("rejects a hard-linked alias before it can rewrite a denied workspace target", () => {
    write(".env", "SECRET=1\n");
    mkdirSync(join(root, "src"), { recursive: true });
    linkSync(join(root, ".env"), join(root, "src", "alias.env"));
    const diff =
      "--- a/src/alias.env\n+++ b/src/alias.env\n@@ -1,1 +1,1 @@\n-SECRET=1\n+SECRET=2\n";
    const validation = validatePatch(info, diff);
    expect(validation.ok).toBe(false);
    expect(validation.reasons.map((reason) => reason.code)).toContain("path-denied");
    expect(() => applyPatch(info, diff, { applyEnabled: true, signal: liveSignal() })).toThrow(
      PatchValidationError,
    );
    expect(read(".env")).toBe("SECRET=1\n");
  });

  it("rejects a hard-linked alias before it can rewrite an out-of-workspace target", () => {
    const outside = makeWorkspace();
    try {
      writeFileSync(join(outside.root, "victim.txt"), "one\ntwo\n", "utf8");
      mkdirSync(join(root, "src"), { recursive: true });
      linkSync(join(outside.root, "victim.txt"), join(root, "src", "alias.txt"));
      const diff =
        "--- a/src/alias.txt\n+++ b/src/alias.txt\n@@ -1,2 +1,2 @@\n one\n-two\n+PWNED\n";
      const validation = validatePatch(info, diff);
      expect(validation.ok).toBe(false);
      expect(validation.reasons.map((reason) => reason.code)).toContain("path-denied");
      expect(() => applyPatch(info, diff, { applyEnabled: true, signal: liveSignal() })).toThrow(
        PatchValidationError,
      );
      expect(readFileSync(join(outside.root, "victim.txt"), "utf8")).toBe("one\ntwo\n");
    } finally {
      rmSync(outside.root, { recursive: true, force: true });
    }
  });
});

// The option lifts the one heuristic and nothing else: every refusal below carries the same literal
// backslash-n text the option exists to admit, and each must still fire (#3876 review).
describe("validatePatch — verbatim line-break markers lift only that heuristic", () => {
  const MARKER_TEXT = '"a\\n-b"';

  it.each([
    {
      title: "an out-of-workspace target",
      diff: `--- a/../../etc/passwd\n+++ b/../../etc/passwd\n@@ -1,1 +1,1 @@\n-x\n+${MARKER_TEXT}\n`,
      code: "path-unsafe",
      limits: undefined,
    },
    {
      title: "a denied target",
      diff: `--- /dev/null\n+++ b/.env\n@@ -0,0 +1,1 @@\n+SECRET=${MARKER_TEXT}\n`,
      code: "path-denied",
      limits: undefined,
    },
    {
      title: "a git binary patch",
      diff: `--- a/x\n+++ b/x\nGIT binary patch\nliteral ${MARKER_TEXT}\n`,
      code: "binary",
      limits: undefined,
    },
    {
      title: "too many changed lines",
      diff: TABLE_DIFF,
      code: "line-limit",
      limits: { maxPatchBytes: 9_999, maxChangedLines: 0, maxFilesChanged: 9 },
    },
    {
      title: "an oversized diff",
      diff: TABLE_DIFF,
      code: "size-limit",
      limits: { maxPatchBytes: 5, maxChangedLines: 9, maxFilesChanged: 9 },
    },
  ])("still rejects $title", ({ diff, code, limits }) => {
    write("tests/table.test.js", TABLE_FILE);

    const v = validatePatch(info, diff, {
      lineBreakMarkers: "verbatim",
      ...(limits === undefined ? {} : { limits }),
    });

    expect(v.ok).toBe(false);
    expect(v.reasons.map((r) => r.code)).toContain(code);
    expect(v.reasons.map((r) => r.message).join(" ")).not.toContain("escaped newline");
  });

  it("still reports a context-mismatch conflict", () => {
    write("tests/table.test.js", "DIFFERENT\ncontent\n");

    const v = validatePatch(info, TABLE_DIFF, { lineBreakMarkers: "verbatim" });

    expect(v.ok).toBe(false);
    expect(v.conflicts).toHaveLength(1);
    expect(v.conflicts[0]?.path).toBe("tests/table.test.js");
  });

  // A route that validates a changeset re-validates the diff it projects from the selected files.
  // That diff re-renders the same literal text, so it needs the provenance the full diff had, and
  // the engine must keep refusing it without.
  it("re-validates a projected diff only with the provenance of the diff it was projected from", () => {
    write("tests/table.test.js", TABLE_FILE);
    write("src/a.txt", "A0\n");
    const full = `${TABLE_DIFF}--- a/src/a.txt\n+++ b/src/a.txt\n@@ -1 +1 @@\n-A0\n+A1\n`;
    const validation = validatePatch(info, full, { lineBreakMarkers: "verbatim" });

    const projected = projectValidatedPatch(validation, ["tests/table.test.js"]);

    expect(projected).toContain(String.raw`Amount\n----`);
    expect(projected).not.toContain("src/a.txt");
    expect(validatePatch(info, projected, { lineBreakMarkers: "verbatim" }).ok).toBe(true);
    expect(validatePatch(info, projected).ok).toBe(false);
  });
});

describe("renderDryRun", () => {
  it("previews an OK patch and writes nothing", () => {
    write("src/x.txt", "one\ntwo\n");
    const before = read("src/x.txt");
    const preview = renderDryRun(validatePatch(info, MODIFY_DIFF));
    expect(preview).toContain("PATCH OK");
    expect(preview).toContain("modify src/x.txt");
    expect(read("src/x.txt")).toBe(before);
  });

  it("previews a rejected patch with the reason", () => {
    const preview = renderDryRun(
      validatePatch(info, "--- /dev/null\n+++ b/.env\n@@ -0,0 +1,1 @@\n+S=1\n"),
    );
    expect(preview).toContain("PATCH REJECTED");
    expect(preview).toContain("path-denied");
  });
});

describe("projectValidatedPatch", () => {
  it("renders only the selected files from a fully validated patch", () => {
    write("src/a.txt", "A0\n");
    write("src/b.txt", "B0\n");
    const diffA = "--- a/src/a.txt\n+++ b/src/a.txt\n@@ -1 +1 @@\n-A0\n+A1\n";
    const diffB = "--- a/src/b.txt\n+++ b/src/b.txt\n@@ -1 +1 @@\n-B0\n+B1\n";
    const validation = validatePatch(info, diffA + diffB);

    const projected = projectValidatedPatch(validation, ["./src/b.txt"]);

    expect(projected).not.toContain("src/a.txt");
    expect(projected).toContain("src/b.txt");
    expect(validatePatch(info, projected).ok).toBe(true);
  });

  it("fails closed for invalid source validation and invalid selections", () => {
    write("src/a.txt", "A0\n");
    const diff = "--- a/src/a.txt\n+++ b/src/a.txt\n@@ -1 +1 @@\n-A0\n+A1\n";
    const validation = validatePatch(info, diff);
    const invalid = validatePatch(info, "not a patch");

    expect(() => projectValidatedPatch(invalid, ["src/a.txt"])).toThrow(PatchValidationError);
    expect(() => projectValidatedPatch(validation, [])).toThrow(PatchValidationError);
    expect(() => projectValidatedPatch(validation, ["src/missing.txt"])).toThrow(
      PatchValidationError,
    );
    expect(() => projectValidatedPatch(validation, ["src/a.txt", "./src/a.txt"])).toThrow(
      PatchValidationError,
    );
  });
});

describe("applyPatch — fail-closed", () => {
  it("throws PatchApplyDisabledError and writes nothing when applyEnabled is false", () => {
    write("src/x.txt", "one\ntwo\n");
    const before = read("src/x.txt");
    expect(() =>
      applyPatch(info, MODIFY_DIFF, { applyEnabled: false, signal: liveSignal() }),
    ).toThrow(PatchApplyDisabledError);
    expect(read("src/x.txt")).toBe(before);
  });

  it("applies a valid modify and reports changed files when enabled", () => {
    write("src/x.txt", "one\ntwo\n");
    const result = applyPatch(info, MODIFY_DIFF, { applyEnabled: true, signal: liveSignal() });
    expect(result.changedFiles).toEqual(["src/x.txt"]);
    expect(read("src/x.txt")).toBe("one\nTWO\n");
  });

  it("creates a new file", () => {
    const result = applyPatch(info, CREATE_DIFF, { applyEnabled: true, signal: liveSignal() });
    expect(result.created).toEqual(["src/new.txt"]);
    expect(read("src/new.txt")).toBe("created\n");
  });

  it("applies normal create, modify, and delete changes in one transaction", () => {
    write("src/x.txt", "one\ntwo\n");
    write("src/old.txt", "old\n");

    const result = applyPatch(info, MODIFY_DIFF + CREATE_DIFF + DELETE_DIFF, {
      applyEnabled: true,
      signal: liveSignal(),
    });

    expect(result.changedFiles).toEqual(["src/x.txt", "src/new.txt", "src/old.txt"]);
    expect(result.created).toEqual(["src/new.txt"]);
    expect(result.deleted).toEqual(["src/old.txt"]);
    expect(read("src/x.txt")).toBe("one\nTWO\n");
    expect(read("src/new.txt")).toBe("created\n");
    expect(existsSync(join(root, "src/old.txt"))).toBe(false);
    expect(readdirSync(join(root, "src")).sort()).toEqual(["new.txt", "x.txt"]);
  });

  it("throws PatchValidationError on an invalid patch and writes nothing", () => {
    write("src/x.txt", "DIFFERENT\n");
    expect(() =>
      applyPatch(info, MODIFY_DIFF, { applyEnabled: true, signal: liveSignal() }),
    ).toThrow(PatchValidationError);
    expect(read("src/x.txt")).toBe("DIFFERENT\n");
  });

  it("preserves conflict details on PatchValidationError", () => {
    write("src/x.txt", "DIFFERENT\n");
    try {
      applyPatch(info, MODIFY_DIFF, { applyEnabled: true, signal: liveSignal() });
      throw new Error("applyPatch should reject the conflicting patch");
    } catch (error) {
      expect(error).toBeInstanceOf(PatchValidationError);
      expect((error as PatchValidationError).conflicts).toHaveLength(1);
      expect((error as PatchValidationError).conflicts[0]?.path).toBe("src/x.txt");
    }
  });

  it("throws PatchValidationError with conflicts for a conflict-only failure", () => {
    write("src/new.txt", "already here\n");
    let caught: unknown;
    try {
      applyPatch(info, CREATE_DIFF, { applyEnabled: true, signal: liveSignal() });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(PatchValidationError);
    expect((caught as PatchValidationError).reasons).toHaveLength(0);
    expect((caught as PatchValidationError).conflicts).toHaveLength(1);
    expect((caught as PatchValidationError).conflicts[0]?.path).toBe("src/new.txt");
  });

  it("refuses to write after abort (no partial state)", () => {
    write("src/x.txt", "one\ntwo\n");
    const ctrl = new AbortController();
    ctrl.abort();
    expect(() =>
      applyPatch(info, MODIFY_DIFF, { applyEnabled: true, signal: ctrl.signal }),
    ).toThrow(CommandCancelledError);
    expect(read("src/x.txt")).toBe("one\ntwo\n");
  });

  it.each(["before publication", "after publication"] as const)(
    "removes only newly made parent folders when cancelled %s",
    (when) => {
      mkdirSync(join(root, "keep"));
      const target = join(root, "keep", "new", "nested", "created.txt");
      const diff = CREATE_DIFF.replaceAll("src/new.txt", "keep/new/nested/created.txt");
      const onRollback = vi.fn<NonNullable<ApplyDeps["onRollback"]>>();
      const beforeEffect = (): boolean =>
        !existsSync(when === "before publication" ? dirname(target) : target);

      expect(() =>
        applyPatch(info, diff, {
          applyEnabled: true,
          signal: liveSignal(),
          beforeEffect,
          onRollback,
        }),
      ).toThrow(CommandCancelledError);
      expect(existsSync(target)).toBe(false);
      expect(existsSync(join(root, "keep", "new"))).toBe(false);
      expect(existsSync(join(root, "keep"))).toBe(true);
      expect(onRollback).toHaveBeenCalledExactlyOnceWith(
        when === "before publication" ? "not-written" : "restored",
      );
    },
  );

  it("removes a nested directory tree when its creation aborts the caller signal", () => {
    const controller = new AbortController();
    const parent = join(root, "first", "second");
    const patch = CREATE_DIFF.replaceAll("src/new.txt", "first/second/new.txt");
    const onRollback = vi.fn<NonNullable<ApplyDeps["onRollback"]>>();
    expect(() =>
      applyPatch(info, patch, {
        applyEnabled: true,
        signal: controller.signal,
        beforeEffect: () => {
          if (existsSync(parent)) controller.abort();
          return true;
        },
        onRollback,
      }),
    ).toThrow(CommandCancelledError);
    expect(controller.signal.aborted).toBe(true);
    expect(existsSync(join(root, "first"))).toBe(false);
    expect(onRollback).toHaveBeenCalledOnce();
  });

  it("keeps a newly made directory someone populated before cancellation", () => {
    const target = join(root, "src", "new.txt");
    const external = join(root, "src", "saved-by-person.txt");
    const beforeEffect = (): boolean => {
      if (!existsSync(dirname(target))) return true;
      writeFileSync(external, "keep this\n");
      return false;
    };

    expect(() =>
      applyPatch(info, CREATE_DIFF, { applyEnabled: true, signal: liveSignal(), beforeEffect }),
    ).toThrow(CommandCancelledError);
    expect(existsSync(target)).toBe(false);
    expect(readFileSync(external, "utf8")).toBe("keep this\n");
  });

  it("reports incomplete rollback if the newly made directory was replaced", () => {
    const dir = join(root, "src");
    const moved = join(root, "moved");
    const onRollback = vi.fn<NonNullable<ApplyDeps["onRollback"]>>();
    const beforeEffect = (): boolean => {
      if (!existsSync(dir)) return true;
      renameSync(dir, moved);
      mkdirSync(dir);
      return false;
    };

    expect(() =>
      applyPatch(info, CREATE_DIFF, {
        applyEnabled: true,
        signal: liveSignal(),
        beforeEffect,
        onRollback,
      }),
    ).toThrow("apply failed, rollback incomplete");
    expect(existsSync(dir)).toBe(true);
    expect(existsSync(moved)).toBe(true);
    expect(onRollback).toHaveBeenCalledExactlyOnceWith("incomplete", expect.any(Error));
  });

  it("rolls back already-written files when the signal aborts mid-apply", () => {
    write("src/a.txt", "A0\n");
    write("src/b.txt", "B0\n");
    const diffA = "--- a/src/a.txt\n+++ b/src/a.txt\n@@ -1,1 +1,1 @@\n-A0\n+A1\n";
    const diffB = "--- a/src/b.txt\n+++ b/src/b.txt\n@@ -1,1 +1,1 @@\n-B0\n+B1\n";
    const ctrl = new AbortController();
    const writes: string[] = [];
    const writer = {
      writeFileUtf8: (abs: string, content: string): void => {
        writes.push(`${abs}:${content}`);
        if (abs.endsWith("a.txt")) {
          ctrl.abort();
        }
        writeFileSync(abs, content, "utf8");
      },
      mkdirp: (): void => {
        // The files already exist for this regression.
      },
      remove: (abs: string): void => {
        writes.push(`rm:${abs}`);
        rmSync(abs, { force: true });
      },
      rename: (): void => {
        // Not used by applyPatch.
      },
    };
    expect(() =>
      applyPatch(info, diffA + diffB, {
        applyEnabled: true,
        signal: ctrl.signal,
        writer,
      }),
    ).toThrow(CommandCancelledError);
    expect(read("src/a.txt")).toBe("A0\n");
    expect(read("src/b.txt")).toBe("B0\n");
    expect(writes).toContain(`${join(root, "src/a.txt")}:A1\n`);
    expect(writes).toContain(`${join(root, "src/a.txt")}:A0\n`);
    expect(writes.some((line) => line === `${join(root, "src/b.txt")}:B1\n`)).toBe(false);
  });
});

describe("applyPatch — multi-file atomicity (rollback)", () => {
  const writeCases = [
    {
      kind: "create",
      diff: CREATE_DIFF,
      path: "src/new.txt",
      before: undefined,
      after: "created\n",
    },
    {
      kind: "modify",
      diff: MODIFY_DIFF,
      path: "src/x.txt",
      before: "one\ntwo\n",
      after: "one\nTWO\n",
    },
    {
      kind: "overwrite",
      diff: CREATE_DIFF,
      path: "src/new.txt",
      before: "old\n",
      after: "created\n",
    },
  ];

  const collisions = ["replacement", "byte-identical replacement", "in-place edit"];
  it.each(writeCases.flatMap((entry) => collisions.map((collision) => ({ ...entry, collision }))))(
    "preserves a concurrent $collision on cancellation after a $kind",
    ({ diff, path, before, after, collision }) => {
      if (before !== undefined) write(path, before);
      const target = join(root, path);
      const next = collision === "byte-identical replacement" ? after : "changed\n";
      const inPlace = collision === "in-place edit";
      expect(() =>
        applyPatch(info, diff, {
          applyEnabled: true,
          allowOverwrite: true,
          signal: liveSignal(),
          beforeEffect: () => {
            if (!existsSync(target) || read(path) !== after) return true;
            if (!inPlace) renameSync(target, join(root, "patch.txt"));
            writeFileSync(target, next, { flag: inPlace ? "w" : "wx" });
            return false;
          },
        }),
      ).toThrow("apply failed, rollback incomplete");
      expect(read(path)).toBe(next);
      if (!inPlace) expect(read("patch.txt")).toBe(after);
      const retained = readdirSync(join(root, "src")).filter(
        (name) => join(root, "src", name) !== target,
      );
      expect(retained.map((name) => read(join("src", name)))).toEqual(
        before === undefined ? [] : [before],
      );
    },
  );

  it.each(writeCases)(
    "reports an unconfirmed $kind when a wrapper drops retention and throws after writing",
    ({ diff, path, before, after }) => {
      if (before !== undefined) write(path, before);
      const base = createContainedNodeWorkspaceWriter(root);
      const writer: WorkspaceWriter = {
        ...base,
        writeFileUtf8(absolute, content): void {
          base.writeFileUtf8(absolute, content);
          throw new Error("after publication");
        },
      };
      expect(() =>
        applyPatch(info, diff, {
          applyEnabled: true,
          allowOverwrite: true,
          signal: liveSignal(),
          writer,
        }),
      ).toThrow("apply failed, rollback incomplete");
      expect(read(path)).toBe(after);
    },
  );

  it.each(writeCases)(
    "rolls back a $kind when a writer wrapper throws after publication",
    ({ diff, path, before }) => {
      if (before !== undefined) write(path, before);
      const target = join(root, path);
      const original = before === undefined ? undefined : nodeWorkspaceFs.stat(target);
      const base = createContainedNodeWorkspaceWriter(root);
      const writer: WorkspaceWriter = {
        ...base,
        writeFileUtf8(...args): void {
          base.writeFileUtf8(...args);
          throw new Error("after publication");
        },
      };
      expect(() =>
        applyPatch(info, diff, {
          applyEnabled: true,
          allowOverwrite: true,
          signal: liveSignal(),
          writer,
        }),
      ).toThrow("apply failed, rolled back");
      if (before === undefined) expect(existsSync(target)).toBe(false);
      else {
        expect(read(path)).toBe(before);
        expect(nodeWorkspaceFs.stat(target).fileIdentity).toBe(original?.fileIdentity);
        expect(statSync(target).nlink).toBe(1);
      }
      if (before === undefined) expect(existsSync(join(root, "src"))).toBe(false);
      else expect(readdirSync(join(root, "src"))).toHaveLength(1);
    },
  );

  it.each(writeCases)(
    "does not replace a concurrent file before a $kind",
    ({ diff, path, before }) => {
      if (before !== undefined) write(path, before);
      const target = join(root, path);
      let replaced = false;
      expect(() =>
        applyPatch(info, diff, {
          applyEnabled: true,
          allowOverwrite: true,
          signal: liveSignal(),
          beforeEffect: () => {
            if (!replaced) {
              if (before !== undefined) renameSync(target, join(root, "previous.txt"));
              write(path, "concurrent\n");
              replaced = true;
            }
            return true;
          },
        }),
      ).toThrow("apply failed, no files written");
      expect(read(path)).toBe("concurrent\n");
      expect(readdirSync(join(root, "src"))).toHaveLength(1);
    },
  );

  it.skipIf(process.platform === "win32").each([0o600, 0o755])(
    "restores deleted file permissions after post-delete cancellation (mode %i)",
    (mode) => {
      write("src/old.txt", "old\n");
      const target = join(root, "src/old.txt");
      chmodSync(target, mode);
      expect(() =>
        applyPatch(info, DELETE_DIFF, {
          applyEnabled: true,
          signal: liveSignal(),
          beforeEffect: () => existsSync(target),
        }),
      ).toThrow(CommandCancelledError);
      expect(read("src/old.txt")).toBe("old\n");
      expect(statSync(target).mode & 0o777).toBe(mode);
    },
  );

  it.skipIf(process.platform === "win32").each([0o600, 0o755])(
    "restores deleted file permissions after a later effect fails (mode %i)",
    (mode) => {
      write("src/old.txt", "old\n");
      const target = join(root, "src/old.txt");
      const conflict = join(root, "src/new.txt");
      chmodSync(target, mode);
      expect(() =>
        applyPatch(info, DELETE_DIFF + CREATE_DIFF, {
          applyEnabled: true,
          signal: liveSignal(),
          beforeEffect: () => {
            if (!existsSync(target) && !existsSync(conflict)) mkdirSync(conflict);
            return true;
          },
        }),
      ).toThrow("apply failed, rolled back");
      expect(statSync(conflict).isDirectory()).toBe(true);
      expect(read("src/old.txt")).toBe("old\n");
      expect(statSync(target).mode & 0o777).toBe(mode);
    },
  );

  it("reports incomplete rollback when another writer reclaims a deleted file", () => {
    write("src/old.txt", "old\n");
    const target = join(root, "src/old.txt");
    expect(() =>
      applyPatch(info, DELETE_DIFF, {
        applyEnabled: true,
        signal: liveSignal(),
        beforeEffect: () => {
          if (existsSync(target)) return true;
          writeFileSync(target, "concurrent\n", { flag: "wx" });
          return false;
        },
      }),
    ).toThrow("apply failed, rollback incomplete");
    expect(read("src/old.txt")).toBe("concurrent\n");
    // The failed restoration must leave the only copy of the deleted original recoverable.
    const names = readdirSync(join(root, "src")).filter((name) => name !== "old.txt");
    expect(names.map((name) => read(join("src", name)))).toEqual(["old\n"]);
  });

  it("restores the original file identity and removes every temporary name on cancellation", () => {
    write("src/old.txt", "\uFEFFold\n");
    const target = join(root, "src/old.txt");
    const original = nodeWorkspaceFs.stat(target);
    expect(() =>
      applyPatch(info, DELETE_DIFF, {
        applyEnabled: true,
        signal: liveSignal(),
        beforeEffect: () => existsSync(target),
      }),
    ).toThrow(CommandCancelledError);
    expect(read("src/old.txt")).toBe("\uFEFFold\n");
    expect(nodeWorkspaceFs.stat(target)).toMatchObject({
      fileIdentity: original.fileIdentity,
      mtimeNs: original.mtimeNs,
      hardLinkCount: 1,
    });
    expect(readdirSync(join(root, "src"))).toEqual(["old.txt"]);
  });

  it("refuses a source replaced between planning and removal, even with identical bytes", () => {
    write("src/old.txt", "old\n");
    const target = join(root, "src/old.txt");
    const previous = join(root, "previous.txt");
    expect(() =>
      applyPatch(info, DELETE_DIFF, {
        applyEnabled: true,
        signal: liveSignal(),
        beforeEffect: () => {
          if (!existsSync(previous)) {
            renameSync(target, previous);
            writeFileSync(target, "old\n");
          }
          return true;
        },
      }),
    ).toThrow("apply failed, no files written");
    expect(read("src/old.txt")).toBe("old\n");
    expect(readdirSync(join(root, "src"))).toEqual(["old.txt"]);
  });

  it("refuses to restore a replaced staging entry or delete its replacement", () => {
    write("src/old.txt", "old\n");
    const dir = join(root, "src");
    const target = join(dir, "old.txt");
    expect(() =>
      applyPatch(info, DELETE_DIFF, {
        applyEnabled: true,
        signal: liveSignal(),
        beforeEffect: () => {
          if (existsSync(target)) return true;
          const [name] = readdirSync(dir);
          if (name === undefined) throw new Error("expected a retained file");
          renameSync(join(dir, name), join(root, "original.txt"));
          writeFileSync(join(dir, name), "replacement\n");
          return false;
        },
      }),
    ).toThrow("apply failed, rollback incomplete");
    expect(existsSync(target)).toBe(false);
    expect(read("original.txt")).toBe("old\n");
    expect(readdirSync(dir).map((name) => read(join("src", name)))).toEqual(["replacement\n"]);
  });

  it("refuses a redirected parent during rollback even when it points at the retained file", () => {
    write("src/old.txt", "old\n");
    const dir = join(root, "src");
    const moved = join(root, "moved");
    expect(() =>
      applyPatch(info, DELETE_DIFF, {
        applyEnabled: true,
        signal: liveSignal(),
        beforeEffect: () => {
          if (existsSync(join(dir, "old.txt"))) return true;
          renameSync(dir, moved);
          plantDirectoryRedirect(moved, dir);
          return false;
        },
      }),
    ).toThrow("apply failed, rollback incomplete");
    expect(existsSync(join(moved, "old.txt"))).toBe(false);
    expect(readdirSync(moved).map((name) => read(join("moved", name)))).toEqual(["old\n"]);
  });

  it("reports incomplete rollback for a writer without a retained original", () => {
    write("src/old.txt", "old\n");
    const rec = recordingWriter();
    expect(() =>
      applyPatch(info, DELETE_DIFF, {
        applyEnabled: true,
        signal: liveSignal(),
        writer: rec.writer,
        beforeEffect: () => rec.removes().length === 0,
      }),
    ).toThrow("apply failed, rollback incomplete");
    expect(rec.removes()).toEqual([join(root, "src/old.txt")]);
    expect(rec.writes()).toHaveLength(0);
  });

  it.each([false, true])(
    "reports an unconfirmed deletion if a wrapper drops retention and throws (replacement %s)",
    (replacement) => {
      write("src/old.txt", "old\n");
      const base = createContainedNodeWorkspaceWriter(root);
      const writer: WorkspaceWriter = {
        ...base,
        remove(path): void {
          base.remove(path);
          if (replacement) write("src/old.txt", "new owner\n");
          throw new Error("after removal");
        },
      };
      expect(() =>
        applyPatch(info, DELETE_DIFF, { applyEnabled: true, signal: liveSignal(), writer }),
      ).toThrow("apply failed, rollback incomplete");
      if (replacement) expect(read("src/old.txt")).toBe("new owner\n");
      else expect(existsSync(join(root, "src/old.txt"))).toBe(false);
    },
  );

  it("rolls back a retained deletion if a writer wrapper throws after removal", () => {
    write("src/old.txt", "old\n");
    const base = createContainedNodeWorkspaceWriter(root);
    const writer: WorkspaceWriter = {
      ...base,
      remove(...args): void {
        base.remove(...args);
        throw new Error("after removal");
      },
    };
    expect(() =>
      applyPatch(info, DELETE_DIFF, { applyEnabled: true, signal: liveSignal(), writer }),
    ).toThrow("apply failed, rolled back");
    expect(read("src/old.txt")).toBe("old\n");
    expect(readdirSync(join(root, "src"))).toEqual(["old.txt"]);
  });

  it.each([
    ["same name", DELETE_DIFF + modifyFirstLineDiff("src/old.txt")],
    ["dot segment", DELETE_DIFF + modifyFirstLineDiff("src/./old.txt")],
    ["case variant", DELETE_DIFF + modifyFirstLineDiff("src/OLD.txt")],
    ["delete last", modifyFirstLineDiff("src/old.txt") + DELETE_DIFF],
    ["repeated delete", DELETE_DIFF + DELETE_DIFF],
  ])(
    "refuses a second patch effect on the deleted file before writing (%s)",
    (_description, diff) => {
      write("src/old.txt", "old\n");
      let admitted = false;
      expect(() =>
        applyPatch(info, diff, {
          applyEnabled: true,
          signal: liveSignal(),
          beforeEffect: () => {
            admitted = true;
            return true;
          },
        }),
      ).toThrow(PatchValidationError);
      expect(admitted).toBe(false);
      expect(read("src/old.txt")).toBe("old\n");
    },
  );

  it.each([false, true])(
    "reports a completed rollback only after publication and survives a throwing observer (%s)",
    (published) => {
      write("src/x.txt", "one\ntwo\n");
      const writer = createContainedNodeWorkspaceWriter(root);
      const reports: string[] = [];
      expect(() =>
        applyPatch(info, MODIFY_DIFF, {
          applyEnabled: true,
          signal: liveSignal(),
          writer: {
            ...writer,
            writeFileUtf8(...args): void {
              if (published) writer.writeFileUtf8(...args);
              throw new TypeError("write failed");
            },
          },
          onRollback: (status): never => {
            reports.push(status);
            throw new RangeError("observer failed");
          },
        }),
      ).toThrow(PatchApplyError);
      expect(reports).toEqual([published ? "restored" : "not-written"]);
      expect(read("src/x.txt")).toBe("one\ntwo\n");
    },
  );

  it("rolls back after live authority revocation without guarding remediation", () => {
    write("src/a.txt", "A0\n");
    write("src/b.txt", "B0\n");
    const diff =
      modifyFirstLineDiff("src/a.txt", "A0", "A1") + modifyFirstLineDiff("src/b.txt", "B0", "B1");
    let allowed = true;
    const writes: string[] = [];
    const writer = {
      writeFileUtf8: (path: string, content: string): void => {
        writes.push(content);
        writeFileSync(path, content);
        allowed = false;
      },
      mkdirp: (): void => {
        /* Existing files need no directory creation. */
      },
      remove: (path: string): void => {
        rmSync(path);
      },
      rename: (): void => {
        throw new Error("Unexpected rename");
      },
    };
    expect(() =>
      applyPatch(info, diff, {
        applyEnabled: true,
        signal: liveSignal(),
        writer,
        beforeEffect: () => allowed,
      }),
    ).toThrow(CommandCancelledError);
    expect(read("src/a.txt")).toBe("A0\n");
    expect(read("src/b.txt")).toBe("B0\n");
    expect(writes).toEqual(["A1\n", "A0\n"]);
  });

  it("unwinds completed effects in reverse order when a later write fails", () => {
    const diff = ["a", "b", "c"]
      .map((file) => {
        const path = "src/" + file + ".txt";
        write(path, file + "0\n");
        return modifyFirstLineDiff(path, file + "0", file + "1");
      })
      .join("");
    const writes: string[] = [];
    const writer = {
      ...recordingWriter("unused").writer,
      writeFileUtf8: (path: string, content: string): void => {
        if (content === "c1\n") throw new Error("failed");
        writes.push(content);
        writeFileSync(path, content);
      },
    };
    expect(() =>
      applyPatch(info, diff, { applyEnabled: true, signal: liveSignal(), writer }),
    ).toThrow("apply failed, rolled back");
    expect(writes).toEqual(["a1\n", "b1\n", "b0\n", "a0\n"]);
  });

  it("preserves the write failure and reports an unreadable rollback receipt once", () => {
    write("src/x.txt", "one\ntwo\n");
    const writer = createContainedNodeWorkspaceWriter(root);
    const cause = new TypeError("PRIVATE_write");
    const outcomes: string[] = [];
    const apply = (): void => {
      applyPatch(info, MODIFY_DIFF, {
        applyEnabled: true,
        signal: liveSignal(),
        writer: {
          ...writer,
          writeFileUtf8(path, text, retention): void {
            if (!retention) throw new Error("Missing retention");
            writer.writeFileUtf8(path, text, {
              ...retention,
              retain(change): void {
                retention.retain({
                  restore(): void {
                    change.restore();
                  },
                  get verificationOnly(): true {
                    throw new Error("PRIVATE_receipt");
                  },
                });
              },
            });
            throw cause;
          },
        },
        onRollback(outcome): void {
          outcomes.push(outcome);
        },
      });
    };
    expect(apply).toThrow(expect.objectContaining({ cause, rollbackIncomplete: true }));
    expect(outcomes).toEqual(["incomplete"]);
    expect(read("src/x.txt")).toBe("one\ntwo\n");
  });

  it.each(["a", "b"])(
    "attempts every restoration after %s fails without private messages",
    (missing) => {
      const diff = ["a", "b", "c"]
        .map((file) => {
          const path = "src/" + file + ".txt";
          write(path, file + "0\n");
          return modifyFirstLineDiff(path, file + "0", file + "1");
        })
        .join("");
      const failure = new TypeError("PRIVATE_write");
      const writer = {
        ...recordingWriter("unused").writer,
        writeFileUtf8: (path: string, content: string): void => {
          if (content === "c1\n") throw failure;
          if (content === missing + "0\n") throw new Error("PRIVATE_rollback");
          writeFileSync(path, content);
        },
      };
      const error = ((): unknown => {
        try {
          applyPatch(info, diff, { applyEnabled: true, signal: liveSignal(), writer });
          return undefined;
        } catch (caught) {
          return caught;
        }
      })();
      const restored = missing === "a" ? "b" : "a";
      expect(read("src/" + restored + ".txt")).toBe(restored + "0\n");
      expect(error).toBeInstanceOf(PatchApplyError);
      expect(error).toMatchObject({ rollbackIncomplete: true, cause: failure });
      expect(String(error)).not.toContain("PRIVATE_");
      expect(JSON.stringify(error)).not.toContain("PRIVATE_");
    },
  );

  // Review of 005a6d5c5: with two files the report named only the wrapper, not what went wrong.
  it("reports the first cause when several files cannot be restored", () => {
    const diff = ["a", "b", "c"]
      .map((file) => {
        const path = "src/" + file + ".txt";
        write(path, file + "0\n");
        return modifyFirstLineDiff(path, file + "0", file + "1");
      })
      .join("");
    const first = new RangeError("PRIVATE_first");
    const onRollback = vi.fn<NonNullable<ApplyDeps["onRollback"]>>();
    const writer = {
      ...recordingWriter("unused").writer,
      writeFileUtf8: (path: string, content: string): void => {
        if (content === "c1\n") throw new Error("PRIVATE_write");
        if (content === "b0\n") throw first;
        if (content === "a0\n") throw new Error("PRIVATE_second");
        writeFileSync(path, content);
      },
    };
    expect(() =>
      applyPatch(info, diff, { applyEnabled: true, signal: liveSignal(), writer, onRollback }),
    ).toThrow(PatchApplyError);
    expect(onRollback).toHaveBeenCalledExactlyOnceWith("incomplete", first);
  });

  it("rolls back the first write when a later write fails", () => {
    write("src/a.txt", "A0\n");
    write("src/b.txt", "B0\n");
    const diffA = "--- a/src/a.txt\n+++ b/src/a.txt\n@@ -1,1 +1,1 @@\n-A0\n+A1\n";
    const diffB = "--- a/src/b.txt\n+++ b/src/b.txt\n@@ -1,1 +1,1 @@\n-B0\n+B1\n";
    const failOn = join(root, "src/b.txt");
    const rec = recordingWriter(failOn);
    expect(() =>
      applyPatch(info, diffA + diffB, {
        applyEnabled: true,
        signal: liveSignal(),
        writer: rec.writer,
      }),
    ).toThrow(PatchApplyError);
    // a.txt was restored to its original buffered content during rollback.
    const restoredA = rec.writes().filter((w) => w.path === join(root, "src/a.txt"));
    expect(restoredA.at(-1)?.content).toBe("A0\n");
  });

  it("rolls back and stops when cancellation is requested during the write phase", () => {
    write("src/a.txt", "A0\n");
    write("src/b.txt", "B0\n");
    const diffA = "--- a/src/a.txt\n+++ b/src/a.txt\n@@ -1,1 +1,1 @@\n-A0\n+A1\n";
    const diffB = "--- a/src/b.txt\n+++ b/src/b.txt\n@@ -1,1 +1,1 @@\n-B0\n+B1\n";
    const ctrl = new AbortController();
    const writes: { path: string; content: string }[] = [];
    const writer = {
      writeFileUtf8: (absPath: string, content: string): void => {
        writes.push({ path: absPath, content });
        if (absPath === join(root, "src/a.txt") && content === "A1\n") {
          ctrl.abort();
        }
      },
      mkdirp: (absPath: string): void => {
        writes.push({ path: absPath, content: "mkdir" });
      },
      remove: (absPath: string): void => {
        writes.push({ path: absPath, content: "remove" });
      },
      rename: (fromAbsolute: string, toAbsolute: string): void => {
        writes.push({ path: fromAbsolute, content: `rename:${toAbsolute}` });
      },
    };

    expect(() =>
      applyPatch(info, diffA + diffB, {
        applyEnabled: true,
        signal: ctrl.signal,
        writer,
      }),
    ).toThrow(CommandCancelledError);
    expect(writes.map((w) => [w.path, w.content])).toEqual([
      [join(root, "src"), "mkdir"],
      [join(root, "src/a.txt"), "A1\n"],
      [join(root, "src/a.txt"), "A0\n"],
    ]);
  });
});

// A UTF-8 byte order mark is the file's encoding signature, not its text. Every governed reader
// decodes it away as WHATWG UTF-8 decoding does (the secure workspace read whose digest a changeset
// is bound to, the editor's document read), so the diff the server renders from that text and the
// digest it declares carry no mark. The inspection binds a file to the same decoded text, matches
// such a diff against it and writes the mark back; a diff that spells the mark on its first line,
// as a full-file rewrite of the raw bytes does, still addresses the bytes it spells.
describe("UTF-8 byte order mark", () => {
  const BOM = "\uFEFF";
  const LINE_ENDINGS = [
    ["LF", "\n"],
    ["CRLF", "\r\n"],
  ] as const;

  function decodedText(rel: string): string {
    return new TextDecoder("utf-8").decode(readFileSync(join(root, rel)));
  }

  function bytesOf(rel: string): Buffer {
    return readFileSync(join(root, rel));
  }

  // One body line per entry; a CRLF line keeps its carriage return as diff text, as Git writes it.
  function diffOf(path: string, header: string, lines: readonly string[], eol: string): string {
    const cr = eol === "\r\n" ? "\r" : "";
    const body = lines.map((line) => `${line}${cr}`);
    return [`--- a/${path}`, `+++ b/${path}`, header, ...body, ""].join("\n");
  }

  it.each(LINE_ENDINGS)(
    "binds a %s file with a mark to the text every reader decodes",
    (_name, eol) => {
      write("src/bom.js", `${BOM}one${eol}two${eol}`);
      const diff = diffOf("src/bom.js", "@@ -1,2 +1,2 @@", ["-one", "+ONE", " two"], eol);

      const inspection = inspectPatch(info, diff);
      const file = requiredInspectionFile(inspection, "src/bom.js");

      expect(inspection.validation).toMatchObject({ ok: true, reasons: [], conflicts: [] });
      expect(file.sourceContentHash).toBe(sha256Hex(decodedText("src/bom.js")));
      expect(requiredSourceVersion(file)).toMatchObject({
        sizeBytes: bytesOf("src/bom.js").byteLength,
        contentHash: sha256Hex(decodedText("src/bom.js")),
      });
      expect(file.byteOrderMark).toBe("signature");
      expect(file.original).toBe(`one${eol}two${eol}`);
      expect(file.outcome).toEqual({ content: `ONE${eol}two${eol}`, conflicts: [] });
    },
  );

  it.each(LINE_ENDINGS)(
    "edits the first line of a %s file with a mark and writes the mark back",
    (_name, eol) => {
      write("src/bom.js", `${BOM}one${eol}two${eol}`);
      const diff = diffOf("src/bom.js", "@@ -1,2 +1,2 @@", ["-one", "+ONE", " two"], eol);

      applyPatch(info, diff, { applyEnabled: true, signal: liveSignal() });

      expect(bytesOf("src/bom.js")).toEqual(Buffer.from(`${BOM}ONE${eol}two${eol}`, "utf8"));
      expect(bytesOf("src/bom.js").subarray(0, 3)).toEqual(Buffer.from([0xef, 0xbb, 0xbf]));
    },
  );

  it("keeps the mark when a hunk away from the first line is applied", () => {
    write("src/bom.js", `${BOM}one\ntwo\nthree\nfour\nfive\n`);
    const diff = diffOf("src/bom.js", "@@ -4,2 +4,2 @@", [" four", "-five", "+FIVE"], "\n");

    applyPatch(info, diff, { applyEnabled: true, signal: liveSignal() });

    expect(read("src/bom.js")).toBe(`${BOM}one\ntwo\nthree\nfour\nFIVE\n`);
  });

  it("deletes a file with a mark from its pre-image without the mark", () => {
    write("src/bom.js", `${BOM}one\r\ntwo\r\n`);
    const diff = "--- a/src/bom.js\n+++ /dev/null\n@@ -1,2 +0,0 @@\n-one\r\n-two\r\n";

    expect(validatePatch(info, diff)).toMatchObject({ ok: true, conflicts: [] });
    applyPatch(info, diff, { applyEnabled: true, signal: liveSignal() });

    expect(existsSync(join(root, "src/bom.js"))).toBe(false);
  });

  it("fills a file that holds only a mark and keeps the mark", () => {
    write("src/bom.js", BOM);
    const diff = "--- a/src/bom.js\n+++ b/src/bom.js\n@@ -0,0 +1,1 @@\n+filled\n";

    const file = requiredInspectionFile(inspectPatch(info, diff), "src/bom.js");
    applyPatch(info, diff, { applyEnabled: true, signal: liveSignal() });

    expect(file.sourceContentHash).toBe(sha256Hex(""));
    expect(read("src/bom.js")).toBe(`${BOM}filled\n`);
  });

  it("restores the exact bytes with the mark when a later write fails", () => {
    write("src/bom.js", `${BOM}A0\n`);
    write("src/b.txt", "B0\n");
    const diffA = "--- a/src/bom.js\n+++ b/src/bom.js\n@@ -1,1 +1,1 @@\n-A0\n+A1\n";
    const diffB = "--- a/src/b.txt\n+++ b/src/b.txt\n@@ -1,1 +1,1 @@\n-B0\n+B1\n";
    const rec = recordingWriter(join(root, "src/b.txt"));

    expect(() =>
      applyPatch(info, diffA + diffB, {
        applyEnabled: true,
        signal: liveSignal(),
        writer: rec.writer,
      }),
    ).toThrow(PatchApplyError);
    expect(rec.writes().map((entry) => entry.content)).toEqual([`${BOM}A1\n`, `${BOM}A0\n`]);
  });

  // The full-file rewrite of the workspace replace preflight spells the raw first line, mark and
  // all: that diff addresses the bytes it spells, as it always did.
  it("applies a diff that spells the mark on the first line to the bytes it spells", () => {
    write("src/bom.js", `${BOM}one\ntwo\n`);
    const diff = diffOf(
      "src/bom.js",
      "@@ -1,2 +1,2 @@",
      [`-${BOM}one`, "-two", `+${BOM}one`, "+TWO"],
      "\n",
    );

    const file = requiredInspectionFile(inspectPatch(info, diff), "src/bom.js");
    applyPatch(info, diff, { applyEnabled: true, signal: liveSignal() });

    expect(file.byteOrderMark).toBe("diff-text");
    expect(file.sourceContentHash).toBe(sha256Hex("one\ntwo\n"));
    expect(read("src/bom.js")).toBe(`${BOM}one\nTWO\n`);
  });

  it("removes the mark when a diff that spells it removes it", () => {
    write("src/bom.js", `${BOM}one\n`);
    const diff = diffOf("src/bom.js", "@@ -1,1 +1,1 @@", [`-${BOM}one`, "+one"], "\n");

    applyPatch(info, diff, { applyEnabled: true, signal: liveSignal() });

    expect(bytesOf("src/bom.js")).toEqual(Buffer.from("one\n", "utf8"));
  });

  it("binds a file without a mark and an empty file to their exact text", () => {
    write("src/plain.js", "one\r\ntwo\r\n");
    write("src/empty.js", "");
    const diff =
      diffOf("src/plain.js", "@@ -1,2 +1,2 @@", ["-one", "+ONE", " two"], "\r\n") +
      "--- a/src/empty.js\n+++ b/src/empty.js\n@@ -0,0 +1,1 @@\n+filled\n";

    const inspection = inspectPatch(info, diff);
    const plain = requiredInspectionFile(inspection, "src/plain.js");
    const empty = requiredInspectionFile(inspection, "src/empty.js");
    applyPatch(info, diff, { applyEnabled: true, signal: liveSignal() });

    expect(plain).toMatchObject({
      byteOrderMark: "none",
      sourceContentHash: sha256Hex("one\r\ntwo\r\n"),
    });
    expect(empty).toMatchObject({ byteOrderMark: "none", sourceContentHash: sha256Hex("") });
    expect(read("src/plain.js")).toBe("ONE\r\ntwo\r\n");
    expect(read("src/empty.js")).toBe("filled\n");
  });
});
