// The security mutation scope cut into parts that each finish on one hosted runner. The scope itself
// stays in the two Stryker configurations; a part only says which of their sources and tests belong
// together. One run of everything started 16 test runners on four cores and lost its machine after
// about 75 minutes, every night (#4814).
import { readFileSync } from "node:fs";

import { compareStrings } from "./compare-strings.mjs";

export const GENERAL_CONFIG = "stryker.security.conf.json";
export const DEBUG_LAUNCH_CONFIG = "stryker.debug-launch.security.conf.json";
export const REPORT_ROOT = "reports/mutation";

/**
 * `sources` and `tests` are path beginnings; without them an area is its whole configuration. An area
 * that takes too long for one machine is dealt out to several `machines`: whole files, or slices of
 * its only file. A package sees the build of another one, never its mutated source, so only tests of the
 * mutated packages can find anything. Of those, a part leaves out the ones that only load a mutated
 * module. One that does more must stay: a mutant that runs while a module loads and that no other test
 * runs would count as static, and those are not judged.
 */
const AREAS = Object.freeze([
  {
    id: "gateway",
    config: GENERAL_CONFIG,
    machines: 2,
    sources: ["packages/keiko-model-gateway/"],
    tests: ["packages/keiko-model-gateway/"],
  },
  {
    id: "stores",
    config: GENERAL_CONFIG,
    machines: 2,
    sources: [
      "packages/keiko-security/",
      "packages/keiko-evidence/",
      "packages/keiko-memory-vault/",
      "packages/keiko-server/src/qualityIntelligence/",
    ],
    tests: [
      "packages/keiko-security/",
      "packages/keiko-evidence/",
      "packages/keiko-memory-vault/",
      "packages/keiko-server/src/qualityIntelligence/",
    ],
  },
  {
    id: "authority",
    config: GENERAL_CONFIG,
    sources: ["packages/keiko-contracts/", "packages/keiko-server/src/editor/lsp/"],
    // Also the debugger's tests: its frame codec is built on the mutated one.
    tests: ["packages/keiko-contracts/", "packages/keiko-server/src/editor/"],
  },
  { id: "debug-launch", config: DEBUG_LAUNCH_CONFIG, machines: 3 },
]);

/** One entry per machine: the matrix of mutation-security.yml. */
export const MUTATION_PARTS = Object.freeze(
  AREAS.flatMap(({ machines = 1, ...area }) =>
    Array.from({ length: machines }, (_, machine) => ({
      ...area,
      id: machines === 1 ? area.id : `${area.id}-${String(machine + 1)}`,
      machine,
      machines,
    })),
  ),
);

const readText = (path) => readFileSync(path, "utf8");
const under = (beginnings) => (path) => beginnings.some((beginning) => path.startsWith(beginning));

export const partReport = (id) => `${REPORT_ROOT}/parts/${id}.json`;

/**
 * One machine's slice of a file, as Stryker writes it. Stryker drops a mutant that crosses the edge of
 * a slice, so a cut lies only before a top-level statement: an unindented line after an empty one.
 */
function slice(path, { machine, machines }, lines) {
  const starts = lines.flatMap((line, index) =>
    index > 0 && lines[index - 1] === "" && /^\S/u.test(line) ? [index + 1] : [],
  );
  const cut = (share) => {
    if (share === 0) return 1;
    if (share === machines) return lines.length + 1;
    const even = (lines.length * share) / machines;
    return starts.reduce((best, at) => (Math.abs(at - even) < Math.abs(best - even) ? at : best));
  };
  return `${path}:${String(cut(machine))}-${String(cut(machine + 1) - 1)}`;
}

/** The files one machine takes: the largest first, each to the machine with the least so far. */
function dealt(paths, { machine, machines }, size) {
  const loads = Array.from({ length: machines }, () => ({ bytes: 0, paths: [] }));
  const sized = paths.map((path) => ({ path, bytes: size(path) }));
  sized.sort((left, right) => right.bytes - left.bytes || compareStrings(left.path, right.path));
  for (const { path, bytes } of sized) {
    const lightest = loads.reduce(
      (best, load) => (load.bytes < best.bytes ? load : best),
      loads[0],
    );
    lightest.bytes += bytes;
    lightest.paths.push(path);
  }
  return loads[machine].paths;
}

/** What an area mutates. The general one leaves out what the debug-launch one judges at 100 percent. */
function areaSources(part, config, text) {
  if (part.sources === undefined) return config.mutate;
  const judgedElsewhere = new Set(JSON.parse(text(DEBUG_LAUNCH_CONFIG)).mutate);
  return config.mutate.filter((path) => under(part.sources)(path) && !judgedElsewhere.has(path));
}

/** The Stryker configuration of one part. */
export function partConfig(part, text = readText) {
  const config = JSON.parse(text(part.config));
  const { testFiles } = config;
  const sources = areaSources(part, config, text);
  const isSliced = sources.length === 1 && part.machines > 1;
  return {
    ...config,
    mutate: isSliced
      ? [slice(sources[0], part, text(sources[0]).split("\n"))]
      : dealt(sources, part, (path) => text(path).length),
    testFiles: part.tests === undefined ? testFiles : testFiles.filter(under(part.tests)),
    jsonReporter: { fileName: partReport(part.id) },
  };
}
