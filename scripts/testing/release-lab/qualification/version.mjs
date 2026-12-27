import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const sourceRoots = [
  ".github/workflows/ci.yml",
  ".github/workflows/npm-folder-publish.yml",
  ".github/workflows/npm-folder-qualify.yml",
  ".github/workflows/portable-assets.yml",
  ".github/workflows/release-advance.yml",
  ".github/workflows/release.yml",
  "tests/e2e",
  "tests/support",
  "scripts",
  "packages",
  "docs/feature-contracts.md",
  "docs/owner-decisions.md",
  "docs/adr",
  "docs/qa/instruments",
  "docs/release/1209-perf-evidence.json",
  "docs/release/1580-workspace-perf-evidence.json",
  "docs/release/2952-coding-runtime-calibration.json",
  "docs/release/2952-coding-runtime-perf-evidence.json",
  "docs/release/3415-tool-catalog-calibration.json",
  "docs/release/3415-tool-catalog-perf-evidence.json",
  "package.json",
  "package-lock.json",
  "playwright.config.ts",
  "tsconfig.json",
];
const catalogue = "tests/e2e/journeys/catalogue.json";
const textFile = /\.(?:[cm]?js|[cm]?ts|tsx|jsonl?|md|html|css|ya?ml|txt)$/u;

function inputPaths(root) {
  const output = execFileSync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...sourceRoots],
    {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 8 * 1024 * 1024,
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        HOME: process.env.HOME,
        USERPROFILE: process.env.USERPROFILE,
      },
    },
  );
  return [...new Set(output.split("\0").filter(Boolean))].sort();
}

function addFile(hash, root, file) {
  const path = join(root, file);
  if (!lstatSync(path).isFile()) throw new Error("non-file release lab source");
  const content = readFileSync(path);
  const bytes = textFile.test(file) ? content.toString("utf8").replaceAll("\r\n", "\n") : content;
  hash.update(file + "\0").update(createHash("sha256").update(bytes).digest());
}

// Qualification helpers import compiled workspace modules. These are ignored by Git and
// can differ from their current TypeScript sources after an incomplete build.
function addBuiltFiles(hash, root, dir) {
  for (const entry of readdirSync(join(root, dir), { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name === b.name ? 0 : 1,
  )) {
    const file = dir + "/" + entry.name;
    // A linked directory would otherwise be left out of the digest without a word.
    if (entry.isSymbolicLink()) throw new Error("non-file release lab source");
    if (entry.isDirectory()) addBuiltFiles(hash, root, file);
    else if (/\.(?:js|json)$/u.test(entry.name)) addFile(hash, root, file);
  }
}

export function evidenceVersion(root) {
  const hash = createHash("sha256");
  for (const file of inputPaths(root)) addFile(hash, root, file);
  for (const workspace of readdirSync(join(root, "packages")).sort()) {
    if (!workspace.startsWith("keiko-") || workspace === "keiko-ui") continue;
    addBuiltFiles(hash, root, "packages/" + workspace + "/dist");
  }
  const { labVersion } = JSON.parse(readFileSync(join(root, catalogue), "utf8"));
  if (typeof labVersion !== "string" || !/^[1-9][0-9]*$/u.test(labVersion))
    throw new Error("bad lab schema version");
  return String(labVersion) + "+" + hash.digest("hex");
}
