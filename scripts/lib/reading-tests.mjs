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
  "tests/qa",
  "tests/scripts",
]);

// A guard that needs a program, or that lives among a package's own tests, says so itself.
const MARKED = /^\/\/ quick-check: guard\b/mu;

// Only real imports and calls count: a test that reads sources holds such lines as text. Comments go,
// and the text of single-quoted and template literals, where those fixtures are written.
const NOT_CODE = new RegExp(
  [
    // Comments.
    /\/\/[^\n]*/u,
    /\/\*[\s\S]*?\*\//u,
    // A double-quoted text is kept: module names and the program to start are written that way.
    /("(?:[^"\\\n]|\\.)*")/u,
    /'(?:[^'\\\n]|\\.)*'/u,
    /`(?:[^`\\]|\\.)*`/u,
  ]
    .map(({ source }) => source)
    .join("|"),
  "gu",
);

/** An import of one of `modules`: at the head of the file, or made while running. */
function importOf(modules) {
  const forms = String.raw`(?:^import\b[^;]*?from\s+|\bimport\(\s*|\brequire\(\s*)`;
  return new RegExp(String.raw`${forms}"(?:node:)?(?:${modules})"`, "mu");
}

const SOCKETS = importOf("net|tls|dgram|http|https|http2");
const PROCESSES = importOf("child_process");
const STARTS =
  /(?<![.\w])(?:exec|execSync|execFile|execFileSync|fork|spawn|spawnSync)\(\s*([^\s,)]*)/gu;

/** No sockets, and no program other than Git, which the guards ask for the tracked files. */
export function onlyReads(source) {
  const code = source.replaceAll(NOT_CODE, (_, text) => text ?? "");
  if (SOCKETS.test(code)) return false;
  if (!PROCESSES.test(code)) return true;
  const programs = [...code.matchAll(STARTS)].map(([, program]) => program);
  return programs.length > 0 && programs.every((program) => program === '"git"');
}

function testFiles(cwd, folder) {
  try {
    return readdirSync(join(cwd, folder), { recursive: true })
      .map((name) => `${folder}/${String(name).replaceAll("\\", "/")}`)
      .filter((file) => /\.test\.(?:mjs|ts)$/u.test(file));
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return [];
    throw error;
  }
}

function packageSources(cwd) {
  try {
    return readdirSync(join(cwd, "packages")).map((name) => `packages/${name}/src`);
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

/**
 * The test files to run: `reading` from the guard folders, `marked` from the packages. `others` are
 * the files of the guard folders that are left to the full runs.
 */
export function readingTests(cwd) {
  const read = (file) => readFileSync(join(cwd, file), "utf8");
  const reading = [];
  const others = [];
  for (const file of GUARD_FOLDERS.flatMap((folder) => testFiles(cwd, folder))) {
    const source = read(file);
    (MARKED.test(source) || onlyReads(source) ? reading : others).push(file);
  }
  const marked = packageSources(cwd)
    .flatMap((folder) => testFiles(cwd, folder))
    .filter((file) => MARKED.test(read(file)));
  return { reading: reading.toSorted(), others: others.toSorted(), marked: marked.toSorted() };
}
