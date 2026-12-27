import { describe, expect, it } from "vitest";
import type { CodingWorkbenchNativeActionChange } from "@oscharko-dev/keiko-contracts";
import type { GitEditorDiffFile } from "@oscharko-dev/keiko-contracts";

import { nativeEditDiffFile } from "./nativeEditDiff";

function change(
  patch: string,
  extra: Partial<CodingWorkbenchNativeActionChange> = {},
): CodingWorkbenchNativeActionChange {
  return { path: "src/a.ts", status: "modified", patch, ...extra };
}

function text(file: GitEditorDiffFile): string {
  const signs = { add: "+", del: "-", ctx: " ", meta: "" } as const;
  return file.hunks
    .flatMap((hunk) => [hunk.header, ...hunk.lines.map((line) => signs[line.kind] + line.text)])
    .join("\n");
}

describe("nativeEditDiffFile", () => {
  it("shows every hunk with its line numbers and counts", () => {
    const patch = "@@ -1,2 +1,3 @@\n one\n-two\n+2\n+3\n@@ -9,1 +10,1 @@\n-nine\n+9\n";
    const file = nativeEditDiffFile(change(patch));
    expect(file).toMatchObject({
      path: "src/a.ts",
      status: "modified",
      addedLines: 3,
      removedLines: 2,
      truncated: false,
    });
    expect(file.hunks).toHaveLength(2);
    expect(file.hunks[0]?.lines[1]).toMatchObject({ kind: "del", oldLine: 2, text: "two" });
    expect(`${text(file)}\n`).toBe(patch);
  });

  it.each([
    [
      "content that looks like a file header",
      "@@ -1,2 +1,2 @@\n--- a/other.ts\n+++ b/other.ts\n x\n",
    ],
    ["a missing final newline", "@@ -1,1 +1,1 @@\n-a\n\\ No newline at end of file\n+b\n"],
    ["counts that do not match", "@@ -1,1 +1,1 @@\n-a\n+b\n+c\n--- d\n+++ e\n"],
    ["empty added and context lines", "@@ -1,2 +1,3 @@\n \n+\n+\t\n-\n"],
    ["a line that starts another diff", "@@ -1,1 +1,1 @@\n-a\n+b\ndiff --git a/x b/x\n"],
    ["Windows line endings", "@@ -1,1 +1,1 @@\n-a\r\n+b\r\n"],
  ])("never drops or changes a line: %s", (_name, patch) => {
    const file = nativeEditDiffFile(change(patch));
    expect(`${text(file)}\n`).toBe(patch);
    const lines = patch.split("\n");
    expect(file.addedLines).toBe(lines.filter((line) => line.startsWith("+")).length);
    expect(file.removedLines).toBe(lines.filter((line) => line.startsWith("-")).length);
  });

  it("names a moved file and keeps it without lines", () => {
    const file = nativeEditDiffFile(change("", { previousPath: "src/old.ts" }));
    expect(file).toMatchObject({ oldPath: "src/old.ts", status: "renamed", hunks: [] });
    expect(file).toMatchObject({ addedLines: 0, removedLines: 0 });
  });

  it.each(["added", "deleted"] as const)(
    "keeps the word for a %s file that also moved",
    (status) => {
      const file = nativeEditDiffFile(change("", { previousPath: "src/old.ts", status }));
      expect(file).toMatchObject({ oldPath: "src/old.ts", status });
    },
  );

  it("does not shorten a change beyond the shared parser's default size", () => {
    const added = Array.from({ length: 60_000 }, (_, i) => `+line ${String(i)}`).join("\n");
    const file = nativeEditDiffFile(change(`@@ -0,0 +1,60000 @@\n${added}\n`, { status: "added" }));
    expect(file.addedLines).toBe(60_000);
    expect(file.hunks[0]?.lines).toHaveLength(60_000);
    expect(file.truncated).toBe(false);
  });
});
