import { execFileSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { describe, expect, it } from "vitest";

// This file runs the BUILT package in a child process, so it observes dist/, never the source a
// mutation run instruments: the security mutation config leaves `*.built.test.ts` out
// (stryker.security.conf.json). The in-process cases live in redaction-yaml.stack.test.ts.

/** The child process runs the built output, so a stale build must fail loudly, not pass. */
function assertDistIsCurrent(): void {
  for (const name of [
    "redaction",
    "redaction-yaml",
    "redaction-source-map",
    "redaction-code",
    "redaction-diff",
    "redaction-spelling",
  ]) {
    const built = new URL(`../dist/${name}.js`, import.meta.url);
    const source = new URL(`./${name}.ts`, import.meta.url);
    if (!existsSync(built) || statSync(built).mtimeMs < statSync(source).mtimeMs)
      throw new Error(`dist/${name}.js is missing or older than src: run npm run build:packages.`);
  }
}

const SECRET = "hunter2hunter2-value";

/** `git ls-files --debug`-style stat records, spelled as YAML mapping entries. */
function statRecords(count: number): string {
  return Array.from(
    { length: count },
    (_, i) =>
      `f${String(i)}.ctime: 1700000000:${String(i)}\nf${String(i)}.mtime: 1700000000:${String(i)}\n` +
      `f${String(i)}.dev: 16777230\nf${String(i)}.ino: ${String(i)}\nf${String(i)}.uid: 501\n` +
      `f${String(i)}.gid: 20\nf${String(i)}.size: ${String(i * 7)}\n`,
  ).join("");
}

describe("YAML projection never exhausts the call stack in the built package", () => {
  it("projects a 3,000-record listing on a small stack, masking only the secret", () => {
    // A call site on a deep stack leaves little of it: `--stack-size=150` models that. The
    // projection used to spread one argument per mapping entry onto the call stack.
    assertDistIsCurrent();
    const moduleUrl = new URL("../dist/redaction.js", import.meta.url).href;
    const script = `import {readFileSync} from 'node:fs';
      const {redact}=await import(${JSON.stringify(moduleUrl)});
      const text=readFileSync(0,'utf8');
      process.stdout.write(JSON.stringify({out:redact(text)}));`;
    const listing = `${statRecords(3_000)}password: ${SECRET}\n`;
    const result = JSON.parse(
      execFileSync(
        process.execPath,
        ["--stack-size=150", "--input-type=module", "--eval", script],
        {
          encoding: "utf8",
          input: listing,
          maxBuffer: 64 * 1024 * 1024,
          timeout: 20_000,
          killSignal: "SIGKILL",
        },
      ),
    ) as { out: string };
    expect(result.out).not.toContain(SECRET);
    expect(result.out.startsWith(statRecords(3_000).slice(0, 4_000))).toBe(true);
    expect(result.out.split("\n").filter((line) => line.includes("[REDACTED]"))).toHaveLength(1);
  });
});
