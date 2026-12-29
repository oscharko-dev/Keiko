// Run from the repository root. Pass --ui for the jsdom suite, then optional file filters.
import { randomInt } from "node:crypto";
import { URL } from "node:url";
import { parseArgs } from "node:util";
import { isMainThread, Worker } from "node:worker_threads";
import { startVitest } from "vitest/node";

async function run() {
  const { values, positionals } = parseArgs({
    options: { ui: { type: "boolean" }, seed: { type: "string" }, name: { type: "string" } },
    allowPositionals: true,
  });
  const seed = Number(values.seed ?? randomInt(1, 2 ** 31));
  if (values.name?.trim() === "") throw new Error("Expected a non-empty test name filter");
  if (!Number.isSafeInteger(seed) || seed < 1) throw new Error("Expected a positive integer seed");
  process.stdout.write(`Timing stress seed ${String(seed)}\n`);

  const load = new Worker(new URL(import.meta.url));
  try {
    const vitest = await startVitest("test", positionals, {
      root: values.ui ? "packages/keiko-ui" : ".",
      watch: false,
      maxWorkers: 1,
      allowOnly: false,
      sequence: { shuffle: true, seed },
      testNamePattern: values.name,
      execArgv: [`--import=${new URL("./lib/stress-scheduling.mjs", import.meta.url).href}`],
    });
    const modules = vitest.state.getTestModules();
    if (!modules.some((file) => !file.children.allTests("passed").next().done)) {
      process.stderr.write(
        "Stress run produced no passing tests. Check the file and name filters.\n",
      );
      process.exitCode = 1;
    }
  } finally {
    await load.terminate();
  }
}

if (isMainThread) await run();
else {
  // Occupy one competing CPU thread for the lifetime of this invocation.
  const counter = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  for (;;) Atomics.add(counter, 0, 1);
}
