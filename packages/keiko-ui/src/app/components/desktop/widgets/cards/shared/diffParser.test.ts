import { describe, expect, it } from "vitest";
import { MAX_DIFF_BYTES, MAX_DIFF_FILES, parseUnifiedDiff } from "./diffParser";

// noUncheckedIndexedAccess: use non-null assertions only in tests where we've
// already asserted the array length, making the element access safe.

function assertDefined<T>(val: T | undefined, label = "value"): T {
  if (val === undefined) throw new Error(`Expected ${label} to be defined`);
  return val;
}

describe("parseUnifiedDiff", () => {
  it.each([
    ["+a\n+b\n+c\n", 3, 0],
    ["-a\n-b\n-c\n", 0, 3],
    ["-a\n-b\n+c\n+d\n", 2, 2],
  ] as const)(
    "keeps line totals across the byte boundary for %s",
    (body, addedLines, removedLines) => {
      const first = "diff --git a/a b/a\n@@ -1 +1 @@\n-x\n+y\n";
      const next =
        "diff --git a/b b/b\n@@ -1," + String(removedLines) + " +1," + String(addedLines) + " @@\n";
      const patch = first + next + body;
      for (const delta of [-1, 0, 1]) {
        const result = parseUnifiedDiff(patch, { maxBytes: patch.length + delta });
        expect(result.truncated).toBe(delta < 0);
        expect(result.files[0]).toMatchObject({ addedLines: 1, removedLines: 1, truncated: false });
        const second = assertDefined(result.files[1]);
        expect(second.truncated).toBe(delta < 0);
        expect(second.lineTotals ?? second).toMatchObject({ addedLines, removedLines });
      }
    },
  );

  it("keeps the previous file exact when the next header is cut", () => {
    const patch = "diff --git a/a b/a\n@@ -1 +1 @@\n-x\n+y\n";
    const next = "diff --git a/z b/z\n@@ -1 +1 @@\n-left\n+right\n";
    const result = parseUnifiedDiff(patch + next, { maxBytes: patch.length + 2 });
    expect(result.truncated).toBe(true);
    expect(result.files).toMatchObject([{ path: "a", truncated: false }]);
  });

  it("keeps a binary and a rename separate from a clipped text file", () => {
    const prefix =
      "diff --git a/p b/p\nBinary files a/p and b/p differ\n" +
      "diff --git a/b b/c\nsimilarity index 100%\nrename from b\nrename to c\n";
    const patch = prefix + "diff --git a/d b/d\n@@ -1 +1,2 @@\n-old\n+one\n+two\n";
    const result = parseUnifiedDiff(patch, { maxBytes: patch.length - 1 });
    expect(result.files).toMatchObject([
      { path: "p", binary: true, truncated: false, addedLines: 0, removedLines: 0 },
      { path: "c", oldPath: "b", truncated: false, addedLines: 0, removedLines: 0 },
      { path: "d", truncated: true, lineTotals: { addedLines: 2, removedLines: 1 } },
    ]);
  });

  it("does not transfer numbers to the wrong section or accept contradictory counts", () => {
    const patch = "diff --git a/a b/a\n@@ -1 +1 @@\n-x\n+y\n";
    const sourceTruncated = true;
    const inconsistent = parseUnifiedDiff(patch, {
      sourceTruncated,
      lineTotals: { addedLines: 0, removedLines: 0 },
    });
    expect(inconsistent.files[0]?.lineTotals).toBeUndefined();
    const ambiguous = parseUnifiedDiff(patch + 'diff --git "a/b" "b/b"\n', {
      sourceTruncated,
      lineTotals: { addedLines: 6000, removedLines: 6000 },
    });
    expect(ambiguous.files[0]?.lineTotals).toBeUndefined();
  });

  it("returns empty result for empty input", () => {
    const result = parseUnifiedDiff("");
    expect(result).toEqual({ files: [], truncated: false, totalBytes: 0 });
  });

  it("parses a single-file diff with one hunk and advances line numbers correctly", () => {
    const raw = [
      "diff --git a/src/foo.ts b/src/foo.ts",
      "--- a/src/foo.ts",
      "+++ b/src/foo.ts",
      "@@ -10,4 +10,5 @@ function foo() {",
      " const x = 1;",
      "-const y = 2;",
      "+const y = 3;",
      "+const z = 4;",
      " return x;",
      "",
    ].join("\n");

    const result = parseUnifiedDiff(raw);
    expect(result.truncated).toBe(false);
    expect(result.files).toHaveLength(1);

    const file = assertDefined(result.files[0], "file");
    expect(file.path).toBe("src/foo.ts");
    expect(file.addedLines).toBe(2);
    expect(file.removedLines).toBe(1);
    expect(file.hunks).toHaveLength(1);

    const hunk = assertDefined(file.hunks[0], "hunk");
    expect(file).toMatchObject({
      layer: "worktree",
      status: "modified",
      binary: false,
      truncated: false,
    });
    expect(hunk).toMatchObject({
      oldStart: 10,
      oldCount: 4,
      newStart: 10,
      newCount: 5,
      truncated: false,
    });
    expect(hunk.lines).toHaveLength(5);

    // context line: both sides advance
    expect(hunk.lines[0]).toMatchObject({
      kind: "ctx",
      oldLine: 10,
      newLine: 10,
      text: "const x = 1;",
    });
    // del line: old advances, new is null
    expect(hunk.lines[1]).toMatchObject({
      kind: "del",
      oldLine: 11,
      newLine: null,
      text: "const y = 2;",
    });
    // add line: old is null, new advances
    expect(hunk.lines[2]).toMatchObject({
      kind: "add",
      oldLine: null,
      newLine: 11,
      text: "const y = 3;",
    });
    // second add
    expect(hunk.lines[3]).toMatchObject({
      kind: "add",
      oldLine: null,
      newLine: 12,
      text: "const z = 4;",
    });
    // context after adds
    expect(hunk.lines[4]).toMatchObject({
      kind: "ctx",
      oldLine: 12,
      newLine: 13,
      text: "return x;",
    });
  });

  it("parses a multi-file diff preserving order and per-file totals", () => {
    const raw = [
      "diff --git a/alpha.ts b/alpha.ts",
      "--- a/alpha.ts",
      "+++ b/alpha.ts",
      "@@ -1,2 +1,3 @@",
      " line1",
      "+line2",
      " line3",
      "diff --git a/beta.ts b/beta.ts",
      "--- a/beta.ts",
      "+++ b/beta.ts",
      "@@ -5,3 +5,2 @@",
      " ctx",
      "-old",
      " ctx2",
      "",
    ].join("\n");

    const result = parseUnifiedDiff(raw);
    expect(result.files).toHaveLength(2);

    const alpha = assertDefined(result.files[0], "alpha");
    expect(alpha.path).toBe("alpha.ts");
    expect(alpha.addedLines).toBe(1);
    expect(alpha.removedLines).toBe(0);

    const beta = assertDefined(result.files[1], "beta");
    expect(beta.path).toBe("beta.ts");
    expect(beta.addedLines).toBe(0);
    expect(beta.removedLines).toBe(1);
  });

  // A model-authored changeset carries no `diff --git` headers; the parser used to keep the first
  // hunk open past its announced line counts, so the second file's `--- a/…` / `+++ b/…` header
  // rendered as a deleted and an added line and the second file vanished from the change review
  // (workbench end-to-end run, 2026-09-03).
  it("ends a hunk after its announced lines so a headerless second file starts a new file", () => {
    const raw = [
      "--- a/src/math.mjs",
      "+++ b/src/math.mjs",
      "@@ -1,3 +1,4 @@",
      " export function add(a, b) {",
      "+export function subtract(a, b) {",
      "   return a + b;",
      " }",
      "--- a/test/math.test.mjs",
      "+++ b/test/math.test.mjs",
      "@@ -1,2 +1,3 @@",
      ' import { test } from "node:test";',
      '-import { add } from "../src/math.mjs";',
      '+import { add, subtract } from "../src/math.mjs";',
      '+test("subtract", () => {});',
      "",
    ].join("\n");

    const result = parseUnifiedDiff(raw);

    expect(result.files.map((file) => file.path)).toEqual(["src/math.mjs", "test/math.test.mjs"]);
    const first = assertDefined(result.files[0], "first");
    expect(first.addedLines).toBe(1);
    expect(first.removedLines).toBe(0);
    expect(first.hunks[0]?.lines.map((line) => line.kind)).toEqual(["ctx", "add", "ctx", "ctx"]);
    const second = assertDefined(result.files[1], "second");
    expect(second.addedLines).toBe(2);
    expect(second.removedLines).toBe(1);
  });

  it("reflects rename in path and oldPath", () => {
    const raw = [
      "diff --git a/old.ts b/new.ts",
      "--- a/old.ts",
      "+++ b/new.ts",
      "@@ -1 +1 @@",
      " same",
      "",
    ].join("\n");

    const result = parseUnifiedDiff(raw);
    expect(result.files).toHaveLength(1);
    const file = assertDefined(result.files[0], "file");
    expect(file.path).toBe("new.ts");
    expect(file.oldPath).toBe("old.ts");
  });

  it("no-rename: oldPath is absent when a/ and b/ paths are identical", () => {
    const raw = [
      "diff --git a/same.ts b/same.ts",
      "--- a/same.ts",
      "+++ b/same.ts",
      "@@ -1 +1 @@",
      " x",
      "",
    ].join("\n");

    const result = parseUnifiedDiff(raw);
    const file = assertDefined(result.files[0], "file");
    expect(file.oldPath).toBeUndefined();
  });

  it("ends a file name at the tab Git appends to a name with a space", () => {
    // `git diff` writes "--- a/build tools/test.sh<TAB>" for such a path.
    const raw = [
      "diff --git a/build tools/test.sh b/build tools/test.sh",
      "--- a/build tools/test.sh\t",
      "+++ b/build tools/test.sh\t",
      "@@ -1 +1 @@",
      "-echo old",
      "+echo new",
    ].join("\n");
    const [file] = parseUnifiedDiff(raw).files;
    expect(file?.path).toBe("build tools/test.sh");
    // The unchanged path is not a rename.
    expect(file?.oldPath).toBeUndefined();
    expect(file?.status).toBe("modified");
  });

  it("leaves a classic diff's timestamp out of the path", () => {
    const raw = [
      "--- a/notes.txt\t2026-12-03 10:00:00.000000000 +0100",
      "+++ b/notes.txt\t2026-12-03 10:05:00.000000000 +0100",
      "@@ -1 +1 @@",
      "-old",
      "+new",
    ].join("\n");
    const [file] = parseUnifiedDiff(raw).files;
    expect(file?.path).toBe("notes.txt");
    expect(file?.oldPath).toBeUndefined();
  });

  it("captures \\ No newline at end of file as a meta line with null line numbers", () => {
    const raw = [
      "diff --git a/noeol.ts b/noeol.ts",
      "--- a/noeol.ts",
      "+++ b/noeol.ts",
      "@@ -1 +1 @@",
      "-old line",
      "\\ No newline at end of file",
      "+new line",
      "",
    ].join("\n");

    const result = parseUnifiedDiff(raw);
    const hunk = assertDefined(assertDefined(result.files[0], "file").hunks[0], "hunk");
    const metaLine = hunk.lines.find((l) => l.kind === "meta");
    expect(metaLine).toBeDefined();
    expect(metaLine?.oldLine).toBeNull();
    expect(metaLine?.newLine).toBeNull();
    expect(metaLine?.text).toBe("\\ No newline at end of file");
  });

  it("preserves binary state in the shared contract without fabricating hunks", () => {
    const result = parseUnifiedDiff(
      "diff --git a/image.png b/image.png\nBinary files a/image.png and b/image.png differ\n",
    );

    expect(result.files[0]).toMatchObject({
      path: "image.png",
      binary: true,
      hunks: [],
      addedLines: 0,
      removedLines: 0,
    });
  });

  it("preserves hunk body text that resembles file headers", () => {
    const raw = [
      "diff --git a/src/headerish.txt b/src/headerish.txt",
      "--- a/src/headerish.txt",
      "+++ b/src/headerish.txt",
      "@@ -1,3 +1,3 @@",
      "--- literal removed text",
      "+++ literal added text",
      " unchanged",
      "",
    ].join("\n");

    const result = parseUnifiedDiff(raw);
    expect(result.files).toHaveLength(1);

    const file = assertDefined(result.files[0], "file");
    expect(file.path).toBe("src/headerish.txt");
    expect(file.addedLines).toBe(1);
    expect(file.removedLines).toBe(1);

    const hunk = assertDefined(file.hunks[0], "hunk");
    expect(hunk.lines[0]).toMatchObject({ kind: "del", text: "-- literal removed text" });
    expect(hunk.lines[1]).toMatchObject({ kind: "add", text: "++ literal added text" });
    expect(hunk.lines[2]).toMatchObject({ kind: "ctx", text: "unchanged" });
  });

  // #3610 (W20): a model-written changeset carried a hunk with one unchanged context line and no added
  // or removed line, and change review rendered it as a change. Such a hunk changes nothing.
  it("drops a hunk that changes nothing and keeps the file's real hunks", () => {
    const raw = [
      "--- a/src/stock.js",
      "+++ b/src/stock.js",
      "@@ -10,2 +10,2 @@",
      " keep",
      "-old",
      "+new",
      "@@ -32,1 +32,1 @@",
      " unchanged",
      "",
    ].join("\n");

    const file = assertDefined(parseUnifiedDiff(raw).files[0], "file");
    expect(file.hunks).toHaveLength(1);
    expect(assertDefined(file.hunks[0], "hunk").lines.map(({ kind }) => kind)).toEqual([
      "ctx",
      "del",
      "add",
    ]);
    expect(file).toMatchObject({ path: "src/stock.js", addedLines: 1, removedLines: 1 });
  });

  it("keeps a declared file whose only hunk changes nothing, without a hunk", () => {
    const raw = ["--- a/src/noop.js", "+++ b/src/noop.js", "@@ -5 +5 @@", " same", ""].join("\n");

    const file = assertDefined(parseUnifiedDiff(raw).files[0], "file");
    expect(file).toMatchObject({ path: "src/noop.js", addedLines: 0, removedLines: 0 });
    expect(file.hunks).toEqual([]);
  });

  it("parses hunk header without count (default 1)", () => {
    const raw = [
      "diff --git a/x.ts b/x.ts",
      "--- a/x.ts",
      "+++ b/x.ts",
      "@@ -10 +10 @@",
      " ctx",
      "+add",
      "",
    ].join("\n");

    const result = parseUnifiedDiff(raw);
    const hunk = assertDefined(assertDefined(result.files[0], "file").hunks[0], "hunk");
    // oldStart = 10, newStart = 10
    expect(hunk.lines[0]).toMatchObject({ kind: "ctx", oldLine: 10, newLine: 10 });
    expect(hunk.lines[1]).toMatchObject({ kind: "add", oldLine: null, newLine: 11 });
  });

  it("truncates oversized input and sets truncated:true without throwing", () => {
    // Build input larger than MAX_DIFF_BYTES
    const header = [
      "diff --git a/big.ts b/big.ts",
      "--- a/big.ts",
      "+++ b/big.ts",
      "@@ -1,3 +1,3 @@",
      " ctx",
      "-del",
      "+add",
      "",
    ].join("\n");

    // Pad to exceed the limit with valid diff add-lines
    const padding = "+added line\n".repeat(
      Math.ceil((MAX_DIFF_BYTES + 1024) / "+added line\n".length),
    );
    const raw = header + padding;

    const result = parseUnifiedDiff(raw);
    expect(result.truncated).toBe(true);
    expect(result.totalBytes).toBeGreaterThan(MAX_DIFF_BYTES);
    // The prefix must have parsed cleanly — no exception and files array is populated
    expect(result.files.length).toBeGreaterThan(0);
  });

  it("parses a larger diff in full when the caller states its own byte bound", () => {
    const header = ["--- /dev/null", "+++ b/big.ts", "@@ -0,0 +1,30000 @@", ""].join("\n");
    const raw = header + "+added line of a generated file\n".repeat(30_000);
    expect(raw.length).toBeGreaterThan(MAX_DIFF_BYTES);

    const bounded = parseUnifiedDiff(raw, { maxBytes: 8 * 1024 * 1024 });
    expect(bounded.truncated).toBe(false);
    expect(bounded.files[0]?.addedLines).toBe(30_000);

    // The default display bound is unchanged for every other surface.
    expect(parseUnifiedDiff(raw).truncated).toBe(true);
    // A caller's bound still truncates what goes past it.
    const cut = parseUnifiedDiff(raw, { maxBytes: 700_000 });
    expect(cut.truncated).toBe(true);
    expect(cut.files[0]?.addedLines).toBeLessThan(30_000);
  });

  // Issue #645 — large diffs must cap the rendered file list and flag truncation so the Review
  // widget never iterates an unbounded files array for generated patches / large repository diffs.
  describe("file-count cap (issue #645)", () => {
    function fileEntry(idx: number): string {
      return [
        `diff --git a/f${String(idx)}.ts b/f${String(idx)}.ts`,
        `--- a/f${String(idx)}.ts`,
        `+++ b/f${String(idx)}.ts`,
        "@@ -1,1 +1,1 @@",
        "-old",
        "+new",
      ].join("\n");
    }

    function buildDiff(fileCount: number): string {
      const parts: string[] = [];
      for (let i = 0; i < fileCount; i += 1) parts.push(fileEntry(i));
      parts.push("");
      return parts.join("\n");
    }

    it("exports MAX_DIFF_FILES as a positive integer", () => {
      expect(typeof MAX_DIFF_FILES).toBe("number");
      expect(MAX_DIFF_FILES).toBeGreaterThan(0);
      expect(Number.isInteger(MAX_DIFF_FILES)).toBe(true);
    });

    it("does NOT mark truncated when the file count is exactly at the cap", () => {
      const result = parseUnifiedDiff(buildDiff(MAX_DIFF_FILES));
      expect(result.files).toHaveLength(MAX_DIFF_FILES);
      expect(result.truncated).toBe(false);
    });

    it("caps file list at MAX_DIFF_FILES and marks truncated:true when more files are present", () => {
      const overshoot = MAX_DIFF_FILES + 50;
      const result = parseUnifiedDiff(buildDiff(overshoot));
      expect(result.files).toHaveLength(MAX_DIFF_FILES);
      expect(result.truncated).toBe(true);
    });

    it("preserves the first N file headers in input order", () => {
      const result = parseUnifiedDiff(buildDiff(MAX_DIFF_FILES + 3));
      expect(result.files[0]?.path).toBe("f0.ts");
      expect(result.files[MAX_DIFF_FILES - 1]?.path).toBe(`f${String(MAX_DIFF_FILES - 1)}.ts`);
    });
  });

  it("mutation guard: 2 added + 1 removed reports addedLines:2 removedLines:1", () => {
    const raw = [
      "diff --git a/m.ts b/m.ts",
      "--- a/m.ts",
      "+++ b/m.ts",
      "@@ -1,3 +1,4 @@",
      " ctx",
      "-del",
      "+add1",
      "+add2",
      " ctx2",
      "",
    ].join("\n");

    const result = parseUnifiedDiff(raw);
    const file = assertDefined(result.files[0], "file");
    expect(file.addedLines).toBe(2);
    expect(file.removedLines).toBe(1);
  });

  // Covers the "--- /dev/null" branch of handleFileHeaderMinusLine: an added
  // file has no prior version, so status must be "added".
  it("marks a new file as status:added when --- /dev/null is encountered", () => {
    const raw = [
      "diff --git a/new.ts b/new.ts",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/new.ts",
      "@@ -0,0 +1,1 @@",
      "+hello",
      "",
    ].join("\n");
    const result = parseUnifiedDiff(raw);
    const file = assertDefined(result.files[0], "file");
    expect(file.status).toBe("added");
    expect(file.addedLines).toBe(1);
  });

  // Covers the "+++ /dev/null" branch of handleFileHeaderPlusLine: a deleted
  // file has no target version, so status must be "deleted".
  it("marks a deleted file as status:deleted when +++ /dev/null is encountered", () => {
    const raw = [
      "diff --git a/old.ts b/old.ts",
      "deleted file mode 100644",
      "--- a/old.ts",
      "+++ /dev/null",
      "@@ -1,1 +0,0 @@",
      "-was here",
      "",
    ].join("\n");
    const result = parseUnifiedDiff(raw);
    const file = assertDefined(result.files[0], "file");
    expect(file.status).toBe("deleted");
    expect(file.removedLines).toBe(1);
  });

  // Covers handleBinaryMarkerLine's alternative binary-patch signature.
  it("recognises the 'GIT binary patch' marker as binary content", () => {
    const raw = [
      "diff --git a/blob.bin b/blob.bin",
      "index 0000000..1111111 100644",
      "GIT binary patch",
      "literal 0",
      "HcmV?d00001",
      "",
    ].join("\n");
    const result = parseUnifiedDiff(raw);
    const file = assertDefined(result.files[0], "file");
    expect(file.binary).toBe(true);
    expect(file.hunks).toEqual([]);
  });

  // Covers the "hunk without prior file header" branch of handleHunkHeaderLine:
  // an anonymous file entry is synthesised.
  it("creates an anonymous file entry when a hunk header appears without a diff --git header", () => {
    const raw = ["@@ -1,1 +1,1 @@", "-a", "+b", ""].join("\n");
    const result = parseUnifiedDiff(raw);
    const file = assertDefined(result.files[0], "file");
    expect(file.path).toBe("(unknown)");
    expect(file.addedLines).toBe(1);
    expect(file.removedLines).toBe(1);
  });

  // Covers the empty-line context branch of handleHunkContentLine: an empty
  // line inside a hunk (no space prefix) must still be recorded as a "ctx"
  // line with matched old/new line numbers advanced.
  it("records an empty line inside a hunk as a context line", () => {
    const raw = [
      "diff --git a/e.txt b/e.txt",
      "--- a/e.txt",
      "+++ b/e.txt",
      // #3610: the hunk also adds a line — a hunk of context lines alone changes nothing and is
      // dropped, which is not what this branch test is about.
      "@@ -1,3 +1,4 @@",
      " one",
      "",
      " three",
      "+four",
      "",
    ].join("\n");
    const result = parseUnifiedDiff(raw);
    const file = assertDefined(result.files[0], "file");
    const hunk = assertDefined(file.hunks[0], "hunk");
    const ctxLines = hunk.lines.filter((l) => l.kind === "ctx");
    expect(ctxLines.map((l) => l.text)).toEqual(["one", "", "three"]);
  });

  // A completed file must be flushed before the NEXT `--- /dev/null`, not only before the next
  // `--- a/<path>`: two added files in a header-only diff have no `diff --git` line between them,
  // so the second `/dev/null` header used to update the finished first file's status and the
  // following `+++ b/<second>` then overwrote its path — the first file disappeared from change
  // review and both hunks were reported under the second (#3381 review).
  it("keeps two sequential added files apart without diff --git headers", () => {
    const raw = [
      "--- /dev/null",
      "+++ b/first.txt",
      "@@ -0,0 +1,2 @@",
      "+alpha",
      "+beta",
      "--- /dev/null",
      "+++ b/second.txt",
      "@@ -0,0 +1,1 @@",
      "+gamma",
      "",
    ].join("\n");

    const result = parseUnifiedDiff(raw);

    expect(result.files.map((file) => file.path)).toEqual(["first.txt", "second.txt"]);
    expect(result.files.map((file) => file.status)).toEqual(["added", "added"]);
    const first = assertDefined(result.files[0], "first file");
    const second = assertDefined(result.files[1], "second file");
    expect(first.addedLines).toBe(2);
    expect(second.addedLines).toBe(1);
    expect(assertDefined(first.hunks[0], "first hunk").lines.map((line) => line.text)).toEqual([
      "alpha",
      "beta",
    ]);
    expect(assertDefined(second.hunks[0], "second hunk").lines.map((line) => line.text)).toEqual([
      "gamma",
    ]);
  });
});
