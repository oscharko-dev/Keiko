import { expect, it, vi } from "vitest";
import type { GitProcessRunner, GitProcessResult } from "@oscharko-dev/keiko-git";
import { withDiffTotals, mergedTailTotals } from "./gitDiffTotals.js";

const args = ["diff", "--no-ext-diff", "--no-textconv", "--ours", "--", ":(literal)file"];
const options = { cwd: ".", maxBytes: 4096, timeoutMs: 2000 };
function patch(stdout: string, truncated = false): GitProcessResult {
  return { stdout, truncated, exitCode: 0, signal: null, stderr: "" };
}

it.each<readonly [string, number, number]>([
  ["1\t0\tfile\0", 1, 0],
  ["0\t8999\tfile\0", 0, 8999],
  ["1\t2\tother\u00005\t6\tfile\0", 5, 6],
])("uses only the selected entry for %j", async (output, addedLines, removedLines) => {
  const part = patch("diff --git a/file b/file\n@@ -1 +1 @@\n", true);
  const runner = vi.fn<GitProcessRunner>().mockResolvedValue(patch(output));
  const value = await withDiffTotals(part, args, runner, options);
  expect(value.lineTotals).toEqual({ addedLines, removedLines });
  expect(runner).toHaveBeenCalledWith(
    [...args.slice(0, 4), "--numstat", "-z", ...args.slice(4)],
    options,
  );
});

it("keeps the preview when statistics hit a bound", async () => {
  const part = patch("diff --git a/file b/file\n@@ -1 +1 @@\n", true);
  const runner = vi.fn<GitProcessRunner>().mockResolvedValue(patch("7\t7\tfile\0", true));
  expect(await withDiffTotals(part, args, runner, options)).toBe(part);
});

it("does not run a statistic for binary or complete patches", async () => {
  const runner = vi.fn<GitProcessRunner>();
  const header = "diff --git a/file b/file\n";
  await withDiffTotals(patch(header), args, runner, options);
  await withDiffTotals(
    patch(header + "Binary files a/file and b/file differ\n", true),
    args,
    runner,
    options,
  );
  expect(runner).not.toHaveBeenCalled();
});

it("counts only a complete private no-index snapshot", async () => {
  const part = patch("diff --git a/file b/file\nnew file mode 100644\n@@ -0,0 +1,90 @@\n", true);
  const runner = vi.fn<GitProcessRunner>().mockResolvedValue({
    ...patch("90\t0\t\0/dev/null\0file\0"),
    exitCode: 1,
  });
  const result = await withDiffTotals(
    part,
    ["diff", "--no-index", "--", "/dev/null", "file"],
    runner,
    options,
  );
  expect(result.lineTotals).toEqual({ addedLines: 90, removedLines: 0 });
});

it("counts a renamed file with a tab from the NUL-delimited path pair", async () => {
  const part = patch(
    'diff --git a/b "b/c\\td"\nrename from b\nrename to "c\\td"\n@@ -1 +1 @@\n',
    true,
  );
  const runner = vi.fn<GitProcessRunner>().mockResolvedValue(patch("4\t5\t\0b\0c\td\0"));
  expect((await withDiffTotals(part, args, runner, options)).lineTotals).toEqual({
    addedLines: 4,
    removedLines: 5,
  });
});

it("keeps layers separate when only their join cuts a file", () => {
  const header = "diff --git a/a b/a\n@@ -1 +1 @@\n";
  const first = patch(header + "-a\n+b\n");
  const second = patch(header + "-b\n+c\n@@ -99 +99 @@\n-x\n+y\n");
  const shown = first.stdout + "\n" + header + "-b\n";
  expect(mergedTailTotals([first, second], shown)).toEqual({ addedLines: 2, removedLines: 2 });
});
