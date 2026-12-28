import { compareStableVersions, parseStableVersion } from "./stable-version.mjs";
import { releaseCatalog } from "./ci-version-files.mjs";

export const generatedCutFiles = [
  "packages/keiko-activity-log/src/reader/support-code-inventory.generated.ts",
  "packages/keiko-activity-log/src/reader/support-registry-history.generated.ts",
  "packages/keiko-security/src/fixed-wire-values.generated.ts",
];
const MANIFEST = "package.json";
const CATALOG = "release-impact.catalog.json";
const PUBLISH_GUIDE = "docs/release/release-publish-workflow.md";
const TEXT = new Set(["CHANGELOG.md", PUBLISH_GUIDE, CATALOG]);
const MECHANICAL =
  /^(?:package(?:-lock)?\.json|packages\/keiko-[a-z0-9-]+\/(?:package\.json|src\/version\.ts))$/u;

export function releaseText(path, before, after, version) {
  if (path === CATALOG) return releaseCatalog(before, after, version);
  if (path === PUBLISH_GUIDE) return !after.includes("\0");
  if (path !== "CHANGELOG.md") return false;
  const start = before.indexOf("\n## ") + 1;
  const tail = before.slice(start);
  return (
    start > 0 &&
    after.startsWith(before.slice(0, start) + `## ${version}\n`) &&
    after.endsWith(tail) &&
    !after.slice(start, -tail.length).includes("\n## ")
  );
}

function admittedPath({ path, status }) {
  return (
    status === "M" && (TEXT.has(path) || MECHANICAL.test(path) || generatedCutFiles.includes(path))
  );
}

function mismatch({ entries, before, after }, files, version) {
  for (const { path } of entries) {
    if (TEXT.has(path)) {
      if (!releaseText(path, before(path), after(path), version)) return path;
    } else if (!files.has(path) || files.get(path) !== after(path)) return path;
  }
  for (const [path, expected] of files) {
    if (expected !== after(path)) return path;
  }
  return undefined;
}

function advancing(previous, next) {
  const from = parseStableVersion(previous);
  const to = parseStableVersion(next);
  return from && to && next === to.join(".") && compareStableVersions(to, from) > 0;
}

export async function versionCut(change) {
  const { before, after, entries, prove, regenerate } = change;
  const refused = entries.find((entry) => !admittedPath(entry));
  if (refused) return { cut: false, reason: refused.path };
  const root = JSON.parse(before(MANIFEST));
  const next = JSON.parse(after(MANIFEST));
  if (!advancing(root.version, next.version)) return { cut: false, reason: MANIFEST };
  if ((await prove()) !== true) return { cut: false, reason: "unproven base" };
  const files = await regenerate(next);
  const reason = mismatch(change, files, next.version);
  if (reason) return { cut: false, reason };
  const runtimeChanged =
    JSON.stringify(root.optionalDependencies) !== JSON.stringify(next.optionalDependencies);
  return { cut: true, runtimeChanged, reason: "reproduced version cut" };
}
