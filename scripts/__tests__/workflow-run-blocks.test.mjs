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

// GitHub puts the value of an expression in place before bash reads the block.
function readByBash(run) {
  const block = run.replace(/\$\{\{[^}]*(?:\}(?!\})[^}]*)*\}\}/gu, "x");
  const read = (input) =>
    spawnSync("bash", ["-n"], {
      input,
      encoding: "utf8",
      env: { ...process.env, LC_ALL: "C" },
    });
  const result = read(block);
  // Bash 3.2 can accept an unfinished here-document silently. A real end
  // of input must also expose an unmatched closing parenthesis to the parser.
  const seesEnd = read(block + "\n)\n");
  return { ...result, closed: seesEnd.status !== null && seesEnd.status !== 0 };
}

const accepted = (read) => read.status === 0 && read.stderr === "" && read.closed;

describe.skipIf(process.platform === "win32")("the shell of the workflows", () => {
  const blocks = readdirSync(WORKFLOWS)
    .filter((file) => file.endsWith(".yml"))
    .flatMap(bashBlocks);

  it("is read by bash without a syntax error", () => {
    expect(blocks.length).toBeGreaterThan(100);
    const broken = blocks.flatMap(({ step, at }) => {
      const read = readByBash(step.run);
      return accepted(read) ? [] : [`${at}: ${read.stderr.trim() || "unclosed here-document"}`];
    });
    expect(broken).toEqual([]);
  });

  it.each(["if true; then echo", "cat <<EOF\nnever closed", "echo '${{ a }}"])(
    "refuses the block %j",
    (run) => {
      expect(accepted(readByBash(run))).toBe(false);
    },
  );
});
