import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { resolveHostExecutable, shellCommandForTrustedExecutable } from "./lib/host-executable.mjs";
import { explicitPrivateWorkspaceExclusions, scope } from "./release-workspace-policy.mjs";
import {
  aliasRange,
  descriptorIsSatisfied,
  manifestRuntimeEdges,
  collectRuntimeRequirements,
  manifestRequirements,
  resolveLockfileEdge,
} from "./lib/runtime-requirements.mjs";
import { planRuntimeOverrides } from "./lib/runtime-override-projection.mjs";
import { findForbiddenPaths } from "./package-surface-rules.mjs";

const defaultRepoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function writeJson(path, value) {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function runtimeWorkspaceNames(rootManifest) {
  if (!Array.isArray(rootManifest.bundleDependencies)) {
    throw new TypeError("root package.json must declare the runtime workspace bundle list");
  }
  return rootManifest.bundleDependencies.filter((name) => name.startsWith(scope));
}

function workspaceRecords(repoRoot) {
  const records = new Map();
  const packagesRoot = join(repoRoot, "packages");
  for (const directory of rootManifestDirectories(packagesRoot)) {
    const packageRoot = join(packagesRoot, directory);
    const manifestPath = join(packageRoot, "package.json");
    if (!existsSync(manifestPath)) continue;
    const manifest = readJson(manifestPath);
    records.set(manifest.name, { directory, manifest, packageRoot });
  }
  return records;
}

function rootManifestDirectories(packagesRoot) {
  return readdirSync(packagesRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
}

export function stagedVendorDirectory(workspaceName) {
  if (!workspaceName.startsWith(scope)) {
    throw new TypeError(`workspace package must use the ${scope} scope`);
  }
  const directory = workspaceName.slice(scope.length);
  if (!/^keiko-[a-z0-9-]+$/u.test(directory)) {
    throw new TypeError(`workspace package has an unsafe vendor directory: ${workspaceName}`);
  }
  return directory;
}

// npmjs.com renders the packed README.md without the repository around it, so a relative image or
// link target shows as broken there although GitHub resolves it. The root README is the one source
// for both pages; publishing refuses it while any target is relative.
const ABSOLUTE_README_TARGET = /^(?:https:\/\/|mailto:|#)/u;
const MARKDOWN_TARGET = /\]\(\s*<?([^)\s>]+)/gu;
const REFERENCE_TARGET = /^(?: {0,3}>)* {0,3}\[(?:[^\]\\]|\\.)+\]:\s*<?([^\s>]+)/gmu;
const HTML_TARGET = /\b(?:src|href)\s*=\s*["']?([^"'\s>]+)/giu;

const SRCSET = /\bsrcset\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/giu;

// A URL can contain commas. A trailing comma ends a descriptorless candidate,
// otherwise the descriptors extend to the next comma.
function srcsetTargets(value) {
  const targets = [];
  let rest = value;
  while (rest.length > 0) {
    const url = /^[,\s]*([^\s,]\S*)/u.exec(rest);
    if (!url) break;
    const candidate = url[1];
    let end = candidate.length;
    while (candidate[end - 1] === ",") end -= 1;
    targets.push(candidate.slice(0, end));
    rest = rest.slice(url[0].length);
    if (end === candidate.length) {
      const comma = rest.indexOf(",");
      if (comma < 0) break;
      rest = rest.slice(comma + 1);
    }
  }
  return targets;
}

export function findRelativeReadmeTargets(markdown) {
  const targets = [MARKDOWN_TARGET, REFERENCE_TARGET, HTML_TARGET]
    .flatMap((pattern) => [...markdown.matchAll(pattern)])
    .map((match) => match[1] ?? "");
  for (const [, double, single, bare] of markdown.matchAll(SRCSET)) {
    targets.push(...srcsetTargets(double ?? single ?? bare));
  }
  return [...new Set(targets.filter((target) => !ABSOLUTE_README_TARGET.test(target)))];
}

// Keep the development page live. The copy on npm belongs to the package's release tag,
// including the avatar served from the raw host. Links to other projects keep their own refs.
function stagedReadme(path, manifest) {
  const repository = manifest.repository?.url;
  const slug = /^https:\/\/github\.com\/([^/]+\/[^/]+?)(?:\.git)?$/u.exec(repository)?.[1];
  let markdown = readFileSync(path, "utf8");
  if (slug !== undefined) {
    for (const prefix of [
      `https://github.com/${slug}/blob/`,
      `https://github.com/${slug}/tree/`,
      `https://raw.githubusercontent.com/${slug}/`,
    ]) {
      markdown = markdown.replaceAll(`${prefix}dev/`, `${prefix}v${manifest.version}/`);
    }
  }
  const relativeTargets = findRelativeReadmeTargets(markdown);
  if (relativeTargets.length > 0) {
    throw new Error(
      `README.md has relative targets that npmjs.com cannot render: ${relativeTargets.join(", ")}`,
    );
  }
  return markdown;
}

function copyRootSurface(repoRoot, stageRoot, rootManifest) {
  for (const relativePath of rootManifest.files ?? []) {
    if (relativePath === "vendor") continue;
    const source = resolve(repoRoot, relativePath);
    if (!source.startsWith(`${repoRoot}${sep}`) || !existsSync(source)) {
      throw new Error(`root publish file is missing or unsafe: ${String(relativePath)}`);
    }
    const destination = join(stageRoot, relativePath);
    mkdirSync(dirname(destination), { recursive: true });
    if (relativePath === "README.md") {
      writeFileSync(destination, stagedReadme(source, rootManifest), "utf8");
    } else {
      cpSync(source, destination, { recursive: true });
    }
  }
}

function objectField(manifest, field) {
  const value = manifest[field];
  if (value === undefined) return {};
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`${manifest.name}.${field} must be an object when present`);
  }
  return { ...value };
}

function setObjectField(manifest, field, entries) {
  if (Object.keys(entries).length === 0) {
    Reflect.deleteProperty(manifest, field);
    return;
  }
  manifest[field] = entries;
}

function moveInternalDependenciesToPeers(manifest, runtimeNames, projectedVersions) {
  const peers = objectField(manifest, "peerDependencies");
  const peerMeta = objectField(manifest, "peerDependenciesMeta");
  for (const field of ["dependencies", "optionalDependencies"]) {
    const dependencies = objectField(manifest, field);
    for (const [name, specifier] of Object.entries(dependencies)) {
      const projected = projectedVersions.get(name);
      if (!name.startsWith(scope) && projected === undefined) continue;
      assertRuntimeDependency(manifest.name, field, name, runtimeNames);
      peers[name] = projected ?? specifier;
      if (field === "optionalDependencies") peerMeta[name] = { optional: true };
      Reflect.deleteProperty(dependencies, name);
    }
    setObjectField(manifest, field, dependencies);
  }
  setObjectField(manifest, "peerDependencies", peers);
  setObjectField(manifest, "peerDependenciesMeta", peerMeta);
}

function assertRuntimeDependency(owner, field, name, runtimeNames) {
  if (name.startsWith(scope) && !runtimeNames.has(name))
    throw new Error(`${owner}.${field}.${name} is not a vendored runtime workspace`);
}

function stagedWorkspaceManifest(sourceManifest, runtimeNames, projectedVersions = new Map()) {
  const manifest = structuredClone(sourceManifest);
  moveInternalDependenciesToPeers(manifest, runtimeNames, projectedVersions);
  const peers = objectField(manifest, "peerDependencies");
  for (const name of Object.keys(peers)) {
    const projected = projectedVersions.get(name);
    if (projected !== undefined) peers[name] = projected;
  }
  setObjectField(manifest, "peerDependencies", peers);
  delete manifest.devDependencies;
  delete manifest.scripts;
  delete manifest.bundleDependencies;
  return manifest;
}

function addExportTargets(value, paths) {
  if (typeof value === "string") {
    if (value.startsWith("./")) paths.add(value.slice(2));
    return;
  }
  if (value === null || typeof value !== "object") return;
  for (const entry of Object.values(value)) addExportTargets(entry, paths);
}

function declaredPublishPaths(manifest) {
  if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
    throw new TypeError(`${manifest.name}.files must declare a bounded publish surface`);
  }
  const paths = new Set(manifest.files);
  const bin = manifest.bin;
  if (typeof bin === "string") paths.add(bin);
  if (bin !== null && typeof bin === "object" && !Array.isArray(bin)) {
    for (const target of Object.values(bin)) paths.add(target);
  }
  addExportTargets(manifest.exports, paths);
  for (const field of ["main", "module", "types", "typings"]) {
    if (typeof manifest[field] === "string") paths.add(manifest[field]);
  }
  return [...paths];
}

function normalizedPublishPath(value, packageName) {
  if (typeof value !== "string" || value.length === 0 || isAbsolute(value)) {
    throw new TypeError(`${packageName} declares an invalid publish path`);
  }
  const normalized = value.replace(/^\.\//u, "");
  if (normalized.length === 0 || /(?:^|\/)\.\.(?:\/|$)|[*?[\]{}\\]/u.test(normalized)) {
    throw new TypeError(`${packageName} declares an unsafe or unsupported publish path: ${value}`);
  }
  return normalized;
}

function assertRegularPublishTree(path, packageName, relativePath) {
  const stats = lstatSync(path);
  if (stats.isSymbolicLink()) {
    throw new Error(`${packageName} publish path contains a symlink: ${relativePath}`);
  }
  if (stats.isFile()) return;
  if (!stats.isDirectory()) {
    throw new Error(`${packageName} publish path has an unsupported file type: ${relativePath}`);
  }
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    assertRegularPublishTree(join(path, entry.name), packageName, join(relativePath, entry.name));
  }
}

function copyWorkspaceSurface(sourceRoot, destinationRoot, manifest) {
  for (const value of declaredPublishPaths(manifest)) {
    const relativePath = normalizedPublishPath(value, manifest.name);
    const source = resolve(sourceRoot, relativePath);
    if (!source.startsWith(`${sourceRoot}${sep}`) || !existsSync(source)) {
      throw new Error(`${manifest.name} publish path is missing or unsafe: ${relativePath}`);
    }
    assertRegularPublishTree(source, manifest.name, relativePath);
    const destination = join(destinationRoot, relativePath);
    mkdirSync(dirname(destination), { recursive: true });
    cpSync(source, destination, { recursive: true });
  }
}

export function assertWorkspacePack(result, record, archivePath) {
  if (result.error !== undefined) {
    throw new Error(`${record.manifest.name} archive packer could not spawn`);
  }
  if (result.status !== 0) {
    throw new Error(
      `${record.manifest.name} archive packer failed with status ${String(result.status)}`,
    );
  }
  if (!existsSync(archivePath)) {
    throw new Error(`${record.manifest.name} archive packer produced no archive`);
  }
}

function packedFiles(packageRoot) {
  const files = [];
  const visit = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) visit(path);
      if (entry.isFile()) files.push(relative(packageRoot, path).split(sep).join("/"));
    }
  };
  visit(packageRoot);
  return files.sort((left, right) => left.localeCompare(right));
}

function vendorArchiveName(record) {
  const version = record.manifest.version;
  if (typeof version !== "string" || !/^[0-9A-Za-z.-]+$/u.test(version)) {
    throw new TypeError(`${record.manifest.name} has an unsafe archive version`);
  }
  const name = record.external
    ? externalVendorDirectory(record.manifest.name)
    : `oscharko-dev-${stagedVendorDirectory(record.manifest.name)}`;
  return `${name}-${version}.tgz`;
}

function externalVendorDirectory(name) {
  if (!/^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/u.test(name))
    throw new TypeError("external runtime package has an unsafe name");
  return `runtime-${createHash("sha256").update(name).digest("hex").slice(0, 24)}`;
}

function npmArchiveName(manifest) {
  return `${manifest.name.replace(/^@/u, "").replace("/", "-")}-${manifest.version}.tgz`;
}

function copyExternalSurface(record, destination, relativePath = "") {
  for (const entry of readdirSync(join(record.packageRoot, relativePath), {
    withFileTypes: true,
  })) {
    if (entry.name === "node_modules" || entry.name === "package.json") continue;
    const path = join(relativePath, entry.name);
    if (findForbiddenPaths([path.split(sep).join("/")]).length > 0) continue;
    const source = join(record.packageRoot, path);
    if (entry.isDirectory()) {
      mkdirSync(join(destination, path), { recursive: true });
      copyExternalSurface(record, destination, path);
    } else {
      assertRegularPublishTree(source, record.manifest.name, path);
      mkdirSync(dirname(join(destination, path)), { recursive: true });
      cpSync(source, join(destination, path));
    }
  }
}

export function workspacePackInvocation(npmExecutable, platform = process.platform) {
  return {
    // The outer npm lifecycle must not redirect or dry-run this required private archive.
    args: ["pack", "--silent", "--ignore-scripts", "--pack-destination", ".", "--dry-run=false"],
    command: shellCommandForTrustedExecutable(npmExecutable, platform),
    // SECURITY-SHELL-OK: Windows requires a shell for the trusted npm.cmd executable; argv is static.
    shell: platform === "win32",
  };
}

/** npm global installs must see external ownership only at the root. Incoming bundle edges make
 * Arborist classify absent registry siblings as already bundled and skip their extraction (#3582).
 * Vendor archives retain their full manifest for Yarn's independent package installations. */
export function physicalBundleManifest(source, rootManifest) {
  const manifest = structuredClone(source);
  const bundled = new Set(rootManifest.bundleDependencies);
  const promoted = new Map(manifestRequirements(rootManifest).map((edge) => [edge.name, edge]));
  const optionalOwner = optionalRootOwner(rootManifest, source.name);
  for (const edge of manifestRuntimeEdges(source)) {
    if (bundled.has(edge.name)) continue;
    const rootEdge = promoted.get(edge.name);
    assertRootOwnsPhysicalEdge(source.name, edge, rootEdge, optionalOwner);
    for (const field of [
      "dependencies",
      "optionalDependencies",
      "peerDependencies",
      "peerDependenciesMeta",
    ])
      if (manifest[field] !== undefined) Reflect.deleteProperty(manifest[field], edge.name);
  }
  for (const field of [
    "dependencies",
    "optionalDependencies",
    "peerDependencies",
    "peerDependenciesMeta",
  ])
    if (manifest[field] !== undefined && Object.keys(manifest[field]).length === 0)
      Reflect.deleteProperty(manifest, field);
  return manifest;
}

function optionalRootOwner(manifest, name) {
  return (
    manifest.dependencies?.[name] === undefined &&
    manifest.optionalDependencies?.[name] !== undefined
  );
}

function assertRootOwnsPhysicalEdge(owner, edge, rootEdge, optionalOwner) {
  if (
    rootEdge === undefined ||
    runtimeEdgeIdentity(edge) !== runtimeEdgeIdentity(rootEdge) ||
    (!edge.optional && rootEdge.optional && !optionalOwner) ||
    !descriptorIsSatisfied(edge, aliasRange(rootEdge.range))
  )
    throw new Error(`external runtime edge is not equivalently root-owned: ${owner}.${edge.name}`);
}

function runtimeEdgeIdentity(edge) {
  const descriptor = edge.range.trim();
  if (!descriptor.startsWith("npm:")) return edge.name;
  const target = descriptor.slice("npm:".length);
  const separator = target.lastIndexOf("@");
  const name = separator > 0 ? target.slice(0, separator) : target;
  if (name.length === 0) throw new TypeError("external runtime alias target is empty");
  return name;
}

function packWorkspace(stageRoot, record, runtimeNames, rootManifest) {
  const directory = record.external
    ? externalVendorDirectory(record.manifest.name)
    : stagedVendorDirectory(record.manifest.name);
  const workspaceStage = join(stageRoot, ".vendor-stage", directory);
  const packageRoot = join(workspaceStage, "package");
  const vendorRoot = join(stageRoot, "vendor");
  const manifest = record.stagedManifest ?? stagedWorkspaceManifest(record.manifest, runtimeNames);
  if (!record.external && !existsSync(join(record.packageRoot, "dist"))) {
    throw new Error(`${record.manifest.name} has no built dist directory`);
  }
  mkdirSync(packageRoot, { recursive: true });
  mkdirSync(vendorRoot, { recursive: true });
  if (record.external) copyExternalSurface(record, packageRoot);
  else copyWorkspaceSurface(record.packageRoot, packageRoot, manifest);
  writeJson(join(packageRoot, "package.json"), manifest);
  const archiveName = vendorArchiveName(record);
  const archivePath = join(vendorRoot, archiveName);
  const stagedArchivePath = join(packageRoot, npmArchiveName(manifest));
  const invocation = workspacePackInvocation(resolveHostExecutable("npm"));
  const result = spawnSync(invocation.command, invocation.args, {
    cwd: packageRoot,
    encoding: "utf8",
    // SECURITY-SHELL-OK: Windows requires a shell for the trusted npm.cmd executable. Every
    // shell-visible argument is static; the dynamic destination is handled with renameSync.
    shell: invocation.shell,
  });
  assertWorkspacePack(result, record, stagedArchivePath);
  renameSync(stagedArchivePath, archivePath);
  const files = packedFiles(packageRoot);
  const bundledRoot = join(stageRoot, "node_modules", ...record.manifest.name.split("/"));
  mkdirSync(dirname(bundledRoot), { recursive: true });
  cpSync(packageRoot, bundledRoot, { recursive: true });
  writeJson(join(bundledRoot, "package.json"), physicalBundleManifest(manifest, rootManifest));
  rmSync(workspaceStage, { recursive: true, force: true });
  return {
    name: record.manifest.name,
    archivePath: `vendor/${archiveName}`,
    files,
    manifest,
  };
}

function lockedDependencyVersion(lockfile, origin, dependencyName) {
  const packages = new Map(Object.entries(lockfile.packages ?? {}));
  const key = resolveLockfileEdge(packages, origin, dependencyName);
  const version = packages.get(key)?.version;
  if (typeof version === "string" && version.length > 0) return version;
  // The published package installs every promoted dependency at its own root, and the release smoke
  // proves that shape from the root's lockfile edges, so a copy placed only under a workspace is
  // refused here rather than resolved differently on each path.
  const nested = [...packages.keys()].find((path) =>
    path.endsWith(`/node_modules/${dependencyName}`),
  );
  if (origin === "" && nested !== undefined) {
    throw new Error(
      `${dependencyName} resolves only at ${nested} in package-lock.json, but the published ` +
        "package installs it at its root; regenerate package-lock.json so npm hoists it",
    );
  }
  throw new Error(`${dependencyName} has no resolved runtime version in package-lock.json`);
}

function addExternalDependencies(
  target,
  source,
  runtimeNames,
  owner,
  workspaceDirectory,
  lockfile,
  promotedVersions,
) {
  for (const [name, specifier] of Object.entries(source)) {
    if (runtimeNames.has(name)) continue;
    const version = lockedDependencyVersion(lockfile, workspaceDirectory, name);
    const existing = promotedVersions.get(name);
    if (existing !== undefined && existing !== version) {
      throw new Error(
        `${owner} resolves ${name}@${version} from ${specifier}, which conflicts with the promoted ${existing}`,
      );
    }
    promotedVersions.set(name, version);
    target[name] = version;
  }
}

function rootResolvedVersions(manifest, runtimeNames, lockfile) {
  const versions = new Map();
  for (const field of ["dependencies", "optionalDependencies"]) {
    for (const name of Object.keys(objectField(manifest, field))) {
      if (runtimeNames.has(name)) continue;
      versions.set(name, lockedDependencyVersion(lockfile, "", name));
    }
  }
  return versions;
}

function promoteWorkspacePeers(
  dependencies,
  optionalDependencies,
  workspace,
  runtimeNames,
  record,
  lockfile,
  promotedVersions,
) {
  const peerDependencies = objectField(workspace, "peerDependencies");
  const peerMeta = objectField(workspace, "peerDependenciesMeta");
  const requiredPeers = {};
  const optionalPeers = {};
  for (const [peerName, specifier] of Object.entries(peerDependencies)) {
    if (runtimeNames.has(peerName)) continue;
    const target =
      record.optional === true || peerMeta[peerName]?.optional === true
        ? optionalPeers
        : requiredPeers;
    target[peerName] = specifier;
  }
  for (const [target, peers] of [
    [dependencies, requiredPeers],
    [optionalDependencies, optionalPeers],
  ]) {
    addExternalDependencies(
      target,
      peers,
      runtimeNames,
      workspace.name,
      record.installPath ?? `packages/${record.directory}`,
      lockfile,
      promotedVersions,
    );
  }
}

function promoteWorkspaceDependencies(manifest, runtimeNames, records, lockfile) {
  const dependencies = objectField(manifest, "dependencies");
  const optionalDependencies = objectField(manifest, "optionalDependencies");
  const promotedVersions = rootResolvedVersions(manifest, runtimeNames, lockfile);
  for (const name of runtimeNames) {
    const record = records.get(name);
    const workspace = record?.manifest;
    if (record === undefined || workspace === undefined) {
      throw new Error(`${name} does not map to a workspace manifest`);
    }
    addExternalDependencies(
      dependencies,
      objectField(workspace, "dependencies"),
      runtimeNames,
      name,
      `packages/${record.directory}`,
      lockfile,
      promotedVersions,
    );
    addExternalDependencies(
      optionalDependencies,
      objectField(workspace, "optionalDependencies"),
      runtimeNames,
      name,
      `packages/${record.directory}`,
      lockfile,
      promotedVersions,
    );
    promoteWorkspacePeers(
      dependencies,
      optionalDependencies,
      workspace,
      runtimeNames,
      record,
      lockfile,
      promotedVersions,
    );
  }
  for (const [name, specifier] of Object.entries(optionalDependencies)) {
    const requiredSpecifier = dependencies[name];
    if (requiredSpecifier !== undefined && requiredSpecifier !== specifier) {
      throw new Error(
        `required ${name}@${requiredSpecifier} conflicts with promoted optional ${specifier}`,
      );
    }
  }
  for (const name of Object.keys(dependencies)) Reflect.deleteProperty(optionalDependencies, name);
  setObjectField(manifest, "dependencies", dependencies);
  setObjectField(manifest, "optionalDependencies", optionalDependencies);
}

function stagedRootManifest(
  sourceManifest,
  runtimeNames,
  records,
  lockfile,
  vendorPackages,
  pins = new Map(),
) {
  const manifest = structuredClone(sourceManifest);
  promoteWorkspaceDependencies(manifest, new Set(runtimeNames), records, lockfile);
  promoteAncestorDependencies(manifest, vendorPackages, lockfile);
  const dependencies = objectField(manifest, "dependencies");
  const optionalDependencies = objectField(manifest, "optionalDependencies");
  const archives = new Map(
    vendorPackages.map((vendorPackage) => [vendorPackage.name, vendorPackage.archivePath]),
  );
  for (const record of vendorPackages) {
    const name = record.name;
    const target = dependencyTarget(name, record.optional, dependencies, optionalDependencies);
    target[name] = `file:${record.archivePath}`;
  }
  for (const [name, version] of pins) {
    const target = dependencyTarget(
      name,
      optionalDependencies[name] !== undefined,
      dependencies,
      optionalDependencies,
    );
    target[name] = version;
  }
  for (const name of Object.keys(dependencies)) Reflect.deleteProperty(optionalDependencies, name);
  manifest.dependencies = dependencies;
  setObjectField(manifest, "optionalDependencies", optionalDependencies);
  // npm consumes the root-owned physical bundle; Yarn consumes the same package payloads
  // through tarball-local archives whose manifests retain external dependency ownership.
  manifest.bundleDependencies = [
    ...new Set([...(manifest.bundleDependencies ?? []), ...archives.keys()]),
  ];
  manifest.files = [...new Set([...(manifest.files ?? []), "vendor"])];
  return manifest;
}

function dependencyTarget(name, optional, dependencies, optionalDependencies) {
  return optional === true && dependencies[name] === undefined
    ? optionalDependencies
    : dependencies;
}

function promoteAncestorDependencies(manifest, packages, lockfile) {
  const dependencies = objectField(manifest, "dependencies");
  const optionalDependencies = objectField(manifest, "optionalDependencies");
  const names = new Set(packages.map((record) => record.name));
  const versions = rootResolvedVersions(manifest, names, lockfile);
  for (const record of packages) {
    if (!record.external) continue;
    const owner = record.stagedManifest;
    const required = record.optional === true ? optionalDependencies : dependencies;
    for (const [target, field] of [
      [required, "dependencies"],
      [optionalDependencies, "optionalDependencies"],
    ])
      addExternalDependencies(
        target,
        objectField(owner, field),
        names,
        owner.name,
        record.installPath,
        lockfile,
        versions,
      );
    promoteWorkspacePeers(
      dependencies,
      optionalDependencies,
      owner,
      names,
      record,
      lockfile,
      versions,
    );
  }
  setObjectField(manifest, "dependencies", dependencies);
  setObjectField(manifest, "optionalDependencies", optionalDependencies);
}

function externalRuntimeRecord(repoRoot, ancestor) {
  const packageRoot = join(repoRoot, ancestor.installPath);
  const manifest = readJson(join(packageRoot, "package.json"));
  if (manifest.name !== ancestor.name || manifest.version !== ancestor.version)
    throw new Error("installed runtime override ancestor differs from the lockfile");
  return { ...ancestor, directory: ancestor.installPath, packageRoot, manifest, external: true };
}

/** One plan owns the actual staged manifests and the offline consumer's registry requirements. */
export function prepareRuntimeStagingPlan(repoRoot = defaultRepoRoot) {
  const rootManifest = readJson(join(repoRoot, "package.json"));
  const lockfile = readJson(join(repoRoot, "package-lock.json"));
  const names = runtimeWorkspaceNames(rootManifest);
  const runtimeNames = new Set(names);
  const records = workspaceRecords(repoRoot);
  validateRuntimeRecords(runtimeNames, records);
  const promoted = structuredClone(rootManifest);
  promoteWorkspaceDependencies(promoted, runtimeNames, records, lockfile);
  const sources = [{ origin: "", requirements: manifestRequirements(promoted, runtimeNames) }];
  for (const name of names)
    sources.push({
      origin: `packages/${records.get(name).directory}`,
      requirements: manifestRequirements(records.get(name).manifest, runtimeNames),
    });
  const projection = planRuntimeOverrides(
    new Map(Object.entries(lockfile.packages ?? {})),
    collectRuntimeRequirements(sources),
    rootManifest.overrides,
  );
  const selected = names.map((name) => ({
    ...records.get(name),
    installPath: `packages/${records.get(name).directory}`,
  }));
  selected.push(...projection.ancestors.map((entry) => externalRuntimeRecord(repoRoot, entry)));
  const versions = new Map(projection.pins);
  for (const record of selected) {
    const previous = versions.get(record.manifest.name);
    if (previous !== undefined && previous !== record.manifest.version)
      throw new Error("runtime override ancestors require conflicting versions");
    versions.set(record.manifest.name, record.manifest.version);
  }
  const packages = selected.map((record) => ({
    ...record,
    stagedManifest: stagedWorkspaceManifest(record.manifest, runtimeNames, versions),
    archivePath: `vendor/${vendorArchiveName(record)}`,
  }));
  return {
    runtimeNames,
    packages,
    rootManifest: stagedRootManifest(
      rootManifest,
      runtimeNames,
      records,
      lockfile,
      packages.map((record) => ({ ...record, name: record.manifest.name })),
      projection.pins,
    ),
  };
}

function validateRuntimeRecords(runtimeNames, records) {
  for (const name of runtimeNames) {
    if (explicitPrivateWorkspaceExclusions.has(name)) {
      throw new Error(`${name} is build-time-only and cannot be vendored`);
    }
    if (!records.has(name)) throw new Error(`${name} does not map to a workspace package`);
    const manifest = records.get(name).manifest;
    for (const field of ["dependencies", "optionalDependencies"])
      for (const dependency of Object.keys(objectField(manifest, field)))
        assertRuntimeDependency(name, field, dependency, runtimeNames);
  }
}

export function createStagedPublishPackage({
  repoRoot = defaultRepoRoot,
  temporaryRoot = tmpdir(),
} = {}) {
  const resolvedRepoRoot = resolve(repoRoot);
  const plan = prepareRuntimeStagingPlan(resolvedRepoRoot);
  const stageRoot = mkdtempSync(join(temporaryRoot, "keiko-publish-stage-"));
  const vendorPackages = [];
  try {
    copyRootSurface(resolvedRepoRoot, stageRoot, plan.rootManifest);
    for (const record of plan.packages) {
      vendorPackages.push(packWorkspace(stageRoot, record, plan.runtimeNames, plan.rootManifest));
    }
    rmSync(join(stageRoot, ".vendor-stage"), { recursive: true, force: true });
    writeJson(join(stageRoot, "package.json"), plan.rootManifest);
  } catch (error) {
    rmSync(stageRoot, { recursive: true, force: true });
    throw error;
  }
  return {
    packageDir: stageRoot,
    vendorPackages,
    cleanup: () => rmSync(stageRoot, { recursive: true, force: true }),
  };
}
