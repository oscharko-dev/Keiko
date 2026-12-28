import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { URL } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const WORKFLOWS = new URL("../../.github/workflows/", import.meta.url);

// A step without a shell that only ever runs on Windows is read by PowerShell, also in a job whose
// runner comes from a matrix.
const WINDOWS_ONLY = /^runner\.os == 'Windows'(?: && [^|]*)?$/u;

/** The `run` blocks a bash reads: those of a Linux or macOS job, and any that asks for bash. */
function bashBlocks(file) {
  const workflow = parse(readFileSync(new URL(file, WORKFLOWS), "utf8"));
  return Object.entries(workflow.jobs ?? {}).flatMap(([job, { steps = [], ...rest }]) => {
    const windows = JSON.stringify(rest["runs-on"] ?? "").includes("windows");
    const fallback = rest.defaults?.run?.shell ?? workflow.defaults?.run?.shell;
    return steps
      .map((step, index) => ({ step, at: `${file} ${job} #${String(index)} ${step.name ?? ""}` }))
      .filter(({ step }) => step.run !== undefined)
      .filter(({ step }) => {
        const shell = step.shell ?? fallback;
        if (shell !== undefined) return shell.startsWith("bash");
        return !windows && !WINDOWS_ONLY.test(step.if ?? "");
      });
  });
}

const readByBash = (input) =>
  spawnSync("bash", ["-n"], {
    input,
    encoding: "utf8",
    // Without a locale of its own: a bash that lacks the caller's would warn about it.
    env: { ...process.env, LC_ALL: "C" },
  });

function syntaxProblem(run) {
  // GitHub puts the value of an expression in place before bash reads the block.
  const source = run.replace(/\$\{\{[^}]*(?:\}(?!\})[^}]*)*\}\}/gu, "x");
  const read = readByBash(source);
  if (read.status !== 0 || read.stderr !== "")
    return read.stderr.trim() || "Bash could not read it";
  if (!source.replaceAll("\\\n", "").includes("<<")) return undefined;

  // Bash 3.2 may stop silently inside a here-document. Reaching the final parenthesis
  // produces its specific parse error. The comment absorbs a trailing continuation
  // and is longer than any delimiter that could have come from the original source.
  const nextLine = source.endsWith("\n") ? "" : "\n";
  const comment = "#".repeat(source.length + 1);
  const end = readByBash(`${source}${nextLine}${comment}\n)\n`);
  if (end.status === 2 && end.stderr.includes("unexpected token `)'")) return undefined;
  return "Bash did not parse past the final line";
}

describe.skipIf(process.platform === "win32")("the shell of the workflows", () => {
  const blocks = readdirSync(WORKFLOWS)
    .filter((file) => file.endsWith(".yml"))
    .flatMap(bashBlocks);

  it("is read by bash without a syntax error", () => {
    expect(blocks.length).toBeGreaterThan(100);
    const broken = blocks.flatMap(({ step, at }) => {
      const problem = syntaxProblem(step.run);
      return problem === undefined ? [] : [`${at}: ${problem}`];
    });
    expect(broken).toEqual([]);
  });

  it.each([
    "if true; then echo",
    "cat <<EOF\nnever closed",
    "cat <<''\nnever closed",
    "cat <<''\nnever closed\n",
    "cat <<EOF\\\n",
    "cat <\\\n<EOF\nnever closed",
    "echo '${{ a }}",
  ])("refuses the block %j", (run) => {
    expect(syntaxProblem(run)).toBeDefined();
  });

  it.each(["cat <<'EOF'\n)\nEOF\n", "cat <<''\n)\n\n", "cat <\\\n<EOF\nbody\nEOF"])(
    "accepts the complete block %j",
    (run) => {
      expect(syntaxProblem(run)).toBeUndefined();
    },
  );
});
