// The published actions the CI workflows use, answered on this machine for the local CI run
// (docs/qa/local-ci.md). Each entry does what the action does for the inputs the workflows set; an
// input or action outside this list raises UnavailableHereError, so the step is reported as not
// checked instead of being approximated. Node builtins only (see expressions.mjs).

import { execFileSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  globSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { UnavailableHereError } from "./expressions.mjs";

const OK = Object.freeze({ ok: true, outputs: {} });

function lines(value) {
  return (value ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
}

function requireInputs(name, inputs, supported) {
  const unknown = Object.keys(inputs).filter(
    (key) => !supported.includes(key) && inputs[key] !== "",
  );
  if (unknown.length > 0) throw new UnavailableHereError(`${name} with ${unknown.join(", ")}`);
}

// ---- actions/checkout --------------------------------------------------------------------------

/** The object a checkout asks for: an immutable commit, or a branch of the local origin. */
function checkoutSource(ref) {
  return /^[0-9a-f]{40}$/u.test(ref) ? ref : `refs/heads/${ref}`;
}

/**
 * Opens or closes the dependencies the prepared image holds. They stay closed until the job's own
 * install step: on GitHub a step before it finds none.
 */
export function showPreparedTree(job, open) {
  for (const path of globSync(["node_modules", "packages/*/node_modules"], {
    cwd: job.paths.workspace,
  })) {
    chmodSync(join(job.paths.workspace, path), open ? 0o755 : 0);
  }
}

function clearWorkspace(job) {
  // A job that never installs gets an empty workspace, as on GitHub.
  const kept = job.prepared ? ["node_modules", "packages"] : [];
  for (const entry of readdirSync(job.paths.workspace)) {
    if (!kept.includes(entry)) {
      rmSync(join(job.paths.workspace, entry), { recursive: true, force: true });
    }
  }
}

function checkout(inputs, job) {
  requireInputs("actions/checkout", inputs, ["ref", "fetch-depth", "persist-credentials"]);
  const { workspace, origin } = job.paths;
  const git = (...args) => execFileSync(job.git, args, { cwd: workspace, stdio: "inherit" });
  clearWorkspace(job);
  if (job.prepared) showPreparedTree(job, false);
  git("init", "--quiet");
  git("remote", "add", "origin", origin);
  const source = checkoutSource(inputs.ref || job.sha);
  const target = `+${source}:refs/remotes/pull/${String(job.pullNumber)}/merge`;
  const depth = inputs["fetch-depth"] || "1";
  if (depth === "0") {
    // The whole history is asked for: borrow the origin's objects instead of copying them per job.
    const objects = join(fileURLToPath(origin), "objects");
    writeFileSync(join(workspace, ".git", "objects", "info", "alternates"), `${objects}\n`);
    const everything = ["+refs/heads/*:refs/remotes/origin/*", "+refs/tags/*:refs/tags/*"];
    git("fetch", "--quiet", "origin", ...everything, target);
  } else {
    git("fetch", "--quiet", "--no-tags", `--depth=${depth}`, "origin", target);
  }
  git("checkout", "--quiet", "--force", "--detach", target.split(":")[1]);
  return OK;
}

// npm ci prefers a shrinkwrap over the lockfile, so it decides what an install writes as well.
const MANIFESTS = new Set(["package.json", "package-lock.json", "npm-shrinkwrap.json", ".npmrc"]);

/** The rows of `git ls-tree -r` that decide what an install writes. Equal rows, equal install. */
export function manifestRows(tree) {
  return tree
    .split("\n")
    .filter((row) => MANIFESTS.has(row.split("\t").at(-1).split("/").at(-1)))
    .join("\n");
}

/** True when the workspace holds the manifests the prepared image was installed from. */
export function matchesPreparedTree(job) {
  const tree = execFileSync(job.git, ["ls-tree", "-r", "HEAD"], {
    cwd: job.paths.workspace,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  return manifestRows(tree) === job.manifests;
}

// ---- actions/setup-node ------------------------------------------------------------------------

function setupNode(inputs) {
  requireInputs("actions/setup-node", inputs, ["node-version", "package-manager-cache"]);
  // The steps start the Node.js that runs this agent.
  const installed = process.version;
  if (installed !== `v${inputs["node-version"]}`) {
    // GitHub installs any version. A change of the pinned one asks for the old and the new version. What
    // the later steps answer with this one says nothing about that one.
    const error = new UnavailableHereError(`Node.js ${inputs["node-version"]} (here ${installed})`);
    throw Object.assign(error, { forWholeJob: true });
  }
  console.log(`Node.js ${installed} is installed.`);
  return OK;
}

// ---- actions/cache -----------------------------------------------------------------------------

function expandHome(path) {
  return path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
}

function cacheEntry(inputs, job) {
  requireInputs("actions/cache", inputs, ["path", "key"]);
  const paths = lines(inputs.path);
  if (paths.length !== 1) throw new UnavailableHereError("actions/cache with several paths");
  return {
    stored: join(job.paths.cache, inputs.key.replaceAll(/[^A-Za-z0-9._-]/gu, "_")),
    target: resolve(job.paths.workspace, expandHome(paths[0])),
  };
}

/** As on GitHub, a cache that could not be read does not fail the job. The step reports a miss. */
function copyStored(name, stored, target) {
  try {
    cpSync(stored, target, { recursive: true, verbatimSymlinks: true });
    console.log(`Restored ${name} from an earlier local run.`);
    return true;
  } catch (error) {
    console.log(`${name} was not restored: ${error.message}`);
    return false;
  }
}

function restoreCache(inputs, job) {
  const { stored, target } = cacheEntry(inputs, job);
  if (existsSync(stored)) {
    return { ok: true, outputs: { "cache-hit": String(copyStored(inputs.path, stored, target)) } };
  }
  console.log(`No stored copy of ${inputs.path}.`);
  return { ok: true, outputs: { "cache-hit": "false" } };
}

/** Runs after a green job, like the action's post step. A complete copy is moved into place. */
function saveCache(inputs, job) {
  const { stored, target } = cacheEntry(inputs, job);
  if (existsSync(stored) || !existsSync(target)) return;
  try {
    storeCopy(target, stored);
  } catch (error) {
    // As on GitHub, a cache that could not be stored does not fail the job. The next run stores it.
    console.log(`${inputs.path} was not stored for the next run: ${error.message}`);
  }
}

/** Moves a complete copy into place. The legs of a matrix can store the same key at the same moment. */
function storeCopy(target, stored) {
  const own = mkdtempSync(join(dirname(stored), "partial-"));
  try {
    cpSync(target, join(own, "copy"), { recursive: true, verbatimSymlinks: true });
    renameSync(join(own, "copy"), stored);
  } finally {
    rmSync(own, { recursive: true, force: true });
  }
}

// ---- artifacts ---------------------------------------------------------------------------------

function isHidden(path) {
  return path.split(sep).some((segment) => segment.startsWith(".") && segment.length > 1);
}

function filesBelow(path) {
  if (!lstatSync(path).isDirectory()) return [path];
  return readdirSync(path, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory())
    .map((entry) => join(entry.parentPath, entry.name));
}

function commonDirectory(paths) {
  let common = paths[0];
  const holds = (path) => path === common || path.startsWith(join(common, sep));
  while (!paths.every(holds)) common = dirname(common);
  return common;
}

/** The files an upload selects and the directory their names are relative to. */
function selectUpload(inputs, workspace) {
  const patterns = lines(inputs.path).map((path) =>
    path.endsWith("/") ? path.slice(0, -1) : path,
  );
  if (patterns.some((pattern) => pattern.startsWith("!"))) {
    throw new UnavailableHereError("actions/upload-artifact with an exclusion");
  }
  const roots = patterns.map((path) => {
    const segments = path.split("/");
    const wildcard = segments.findIndex((segment) => segment.includes("*"));
    return resolve(workspace, (wildcard < 0 ? segments : segments.slice(0, wildcard)).join("/"));
  });
  const found = patterns.flatMap((pattern) =>
    globSync(pattern, { cwd: workspace }).map((path) =>
      isAbsolute(path) ? path : join(workspace, path),
    ),
  );
  const includeHidden = inputs["include-hidden-files"] === "true";
  const selected = found.flatMap((path) =>
    filesBelow(path).filter((file) => includeHidden || !isHidden(relative(path, file))),
  );
  if (selected.length === 0) return { files: [], root: workspace };
  const common = commonDirectory(roots);
  const root = selected.length === 1 && selected[0] === common ? dirname(common) : common;
  return { files: [...new Set(selected)], root };
}

function uploadArtifact(inputs, job) {
  requireInputs("actions/upload-artifact", inputs, [
    "name",
    "path",
    "if-no-files-found",
    "include-hidden-files",
    "overwrite",
    "retention-days",
  ]);
  const { files, root } = selectUpload(inputs, job.paths.workspace);
  if (files.length === 0) {
    console.log(`No files found for ${inputs.path}`);
    return { ok: inputs["if-no-files-found"] !== "error", missing: true, outputs: {} };
  }
  const target = join(job.paths.artifacts, inputs.name);
  if (existsSync(target) && inputs.overwrite !== "true") {
    console.error(`An artifact named ${inputs.name} already exists in this run.`);
    return { ok: false, outputs: {} };
  }
  rmSync(target, { recursive: true, force: true });
  for (const file of files) cpSync(file, join(target, relative(root, file)));
  console.log(`Stored ${String(files.length)} file(s) as artifact ${inputs.name}.`);
  return OK;
}

function artifactMatches(name, inputs) {
  if (inputs.name !== undefined) return name === inputs.name;
  const pattern = (inputs.pattern ?? "*").split("*").map((part) => RegExp.escape(part));
  return new RegExp(`^${pattern.join(".*")}$`, "u").test(name);
}

function downloadArtifact(inputs, job) {
  requireInputs("actions/download-artifact", inputs, ["name", "path", "pattern", "merge-multiple"]);
  const target = resolve(job.paths.workspace, inputs.path ?? ".");
  const stored = existsSync(job.paths.artifacts) ? readdirSync(job.paths.artifacts) : [];
  const names = stored.filter((name) => artifactMatches(name, inputs));
  if (names.length === 0 && inputs.name !== undefined) {
    console.error(`Artifact ${inputs.name} was not produced by this run.`);
    return { ok: false, outputs: {} };
  }
  const flat = inputs.name !== undefined || inputs["merge-multiple"] === "true";
  for (const name of names) {
    const destination = flat ? target : join(target, basename(name));
    mkdirSync(destination, { recursive: true });
    cpSync(join(job.paths.artifacts, name), destination, { recursive: true });
  }
  console.log(`Fetched ${String(names.length)} artifact(s).`);
  return OK;
}

const ACTIONS = {
  "actions/checkout": { run: checkout },
  "actions/setup-node": { run: setupNode },
  "actions/cache": { run: restoreCache, post: saveCache },
  "actions/cache/restore": { run: restoreCache },
  "actions/upload-artifact": { run: uploadArtifact },
  "actions/download-artifact": { run: downloadArtifact },
};

/** The local implementation of `owner/name@ref`. */
export function localAction(uses) {
  const name = uses.split("@")[0];
  if (!Object.hasOwn(ACTIONS, name)) throw new UnavailableHereError(`the action ${name}`);
  return ACTIONS[name];
}
