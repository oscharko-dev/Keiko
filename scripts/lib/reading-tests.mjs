// Which tests only read the repository, so that the quick check before a push can run them
// (docs/qa/local-ci.md). They guard the sources themselves, and one of them failing on GitHub costs a
// whole run. A rule, not a list: a new guard is included by itself.

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** Where the guards of the repository live. */
export const GUARD_FOLDERS = Object.freeze([
  "scripts/__tests__",
  "tests/architecture",
  "tests/design-system",
]);

// Only real import statements count: a test that reads sources holds such lines as text.
const SOCKETS = /^import\b[^;]*?from\s+"(?:node:)?(?:net|tls|dgram|http|https|http2)";/mu;
const PROCESSES = /^import\b[^;]*?from\s+"(?:node:)?child_process";/mu;
const STARTS =
  /(?<![.\w])(?:exec|execSync|execFile|execFileSync|fork|spawn|spawnSync)\(\s*([^\s,)]*)/gu;

/** No sockets, and no program other than Git, which the guards ask for the tracked files. */
export function onlyReads(source) {
  if (SOCKETS.test(source)) return false;
  if (!PROCESSES.test(source)) return true;
  const programs = [...source.matchAll(STARTS)].map(([, program]) => program);
  return programs.length > 0 && programs.every((program) => program === '"git"');
}

function testFiles(cwd, folder) {
  try {
    return readdirSync(join(cwd, folder), { recursive: true })
      .map((name) => `${folder}/${String(name).replaceAll("\\", "/")}`)
      .filter((file) => /\.test\.(?:mjs|ts)$/u.test(file));
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

/** The test files of the guard folders, split into those that only read and the others. */
export function readingTests(cwd) {
  const reading = [];
  const others = [];
  for (const file of GUARD_FOLDERS.flatMap((folder) => testFiles(cwd, folder))) {
    (onlyReads(readFileSync(join(cwd, file), "utf8")) ? reading : others).push(file);
  }
  return { reading: reading.toSorted(), others: others.toSorted() };
}
