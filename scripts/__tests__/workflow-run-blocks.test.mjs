import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { URL } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const WORKFLOWS = new URL("../../.github/workflows/", import.meta.url);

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
        return shell === undefined ? !windows : shell.startsWith("bash");
      });
  });
}

describe.skipIf(process.platform === "win32")("the shell of the workflows", () => {
  const blocks = readdirSync(WORKFLOWS)
    .filter((file) => file.endsWith(".yml"))
    .flatMap(bashBlocks);

  it("is read by bash without a syntax error", () => {
    expect(blocks.length).toBeGreaterThan(100);
    const broken = blocks.flatMap(({ step, at }) => {
      // GitHub puts the value of an expression in place before bash reads the block.
      const script = step.run.replace(/\$\{\{[^}]*(?:\}(?!\})[^}]*)*\}\}/gu, "x");
      const read = spawnSync("bash", ["-n"], { input: script, encoding: "utf8" });
      return read.status === 0 ? [] : [`${at}: ${read.stderr.trim()}`];
    });
    expect(broken).toEqual([]);
  });
});
