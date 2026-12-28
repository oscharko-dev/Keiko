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
const MECHANICAL = /^(?:package(?:-lock)?\.json|packages\/keiko-[a-z0-9-]+\/(?:package\.json|src\/version\.ts))$/u;

function trustworthyRun(run, repo, base) {
  return (
    Number.isSafeInteger(run.id) &&
    run.repository?.full_name === repo &&
    run.head_repository?.full_name === repo &&
    run.event === "push" &&
    run.path === ".github/workflows/ci.yml" &&
    run.head_branch === "dev" &&
    run.head_sha === base &&
    run.status === "completed" &&
    run.conclusion === "success" &&
    Number.isSafeInteger(run.run_attempt) &&
    run.run_attempt > 0
  );
}

export async function greenBase(repo, base, read) {
  const root = `/repos/${repo}/actions`;
  const page = await read(`${root}/workflows/ci.yml/runs?event=push&branch=dev&head_sha=${base}&per_page=1`);
  if (page.workflow_runs?.length !== 1) return false;
  const [run] = page.workflow_runs;
  if (!trustworthyRun(run, repo, base)) return false;
  const { jobs, total_count: total } = await read(
    `${root}/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`,
  );
  if (jobs.length !== total) return false;
  const verdicts = jobs.filter((job) => job.name === "ci");
  const [ci] = verdicts;
  return (
    verdicts.length === 1 &&
    ci.head_sha === base &&
    ci.run_id === run.id &&
    ci.run_attempt === run.run_attempt &&
    ci.status === "completed" &&
    ci.conclusion === "success"
  );
}

export function releaseText(path, before, after, version) {
  if (path === CATALOG) return releaseCatalog(before, after, version);
  if (path === PUBLISH_GUIDE) return !after.includes("\0");
  if (path !== "CHANGELOG.md") return false;
  const start = before.indexOf("\n## ") + 1;
  const tail = before.slice(start);
  return start > 0 && after.startsWith(before.slice(0, start) + `## ${version}\n`) &&
    after.endsWith(tail) && !after.slice(start, -tail.length).includes("\n## ");
}

function admittedPath({ path, status }) {
  return status === "M" && (TEXT.has(path) || MECHANICAL.test(path) || generatedCutFiles.includes(path));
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
  const runtimeChanged = JSON.stringify(root.optionalDependencies) !== JSON.stringify(next.optionalDependencies);
  return { cut: true, runtimeChanged, reason: "reproduced version cut" };
}
