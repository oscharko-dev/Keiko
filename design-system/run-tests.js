// Runs every reference test in this folder: `node design-system/run-tests.js [chromium|webkit]`.
// CI installs one browser engine per job; test-engines.js skips the tests of the other one.
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { resolve } from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

export const ENGINE_VARIABLE = "KEIKO_DESIGN_ENGINE";
export const ENGINE_NAMES = Object.freeze(["chromium", "webkit"]);

/** Unset means every engine.
 * @param {string | undefined} value */
export function selectEngines(value) {
  if (value === undefined || value === "") return [...ENGINE_NAMES];
  if (!ENGINE_NAMES.includes(value)) throw new Error("Unknown browser engine: " + value);
  return [value];
}

export function testFiles(directory = fileURLToPath(new globalThis.URL(".", import.meta.url))) {
  return readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".test.js"))
    .map((entry) => resolve(entry.parentPath, entry.name))
    .sort((left, right) => left.localeCompare(right, "en"));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const engine = process.argv[2];
  selectEngines(engine);
  const run = spawnSync(process.execPath, ["--test", "--test-concurrency=1", ...testFiles()], {
    stdio: "inherit",
    env: { ...process.env, [ENGINE_VARIABLE]: engine ?? "" },
  });
  process.exitCode = run.status ?? 1;
}
