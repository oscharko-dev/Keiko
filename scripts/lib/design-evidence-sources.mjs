import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { compareStrings } from "./compare-strings.mjs";
import sourcePaths from "../../docs/design-system/evidence/1300/source-inputs.json" with { type: "json" };

// The #1300 proofs are rendered screenshots, computed styles and axe results. A manifest input
// therefore binds them only through what can change that rendering: the resolved packages the UI
// build, the static export and the producers load. Hashing the raw manifests bound them to every
// script rename, every unrelated dependency bump and every release version, which forced a rerun
// (or a manual rebind) on roughly every second merge (#4809). Each manifest is hashed through a
// projection instead; a path without a projection is hashed byte for byte.
const MANIFEST_PROJECTIONS = {
  "package-lock.json": renderClosureProjection,
  "packages/keiko-ui/package.json": uiManifestProjection,
};

// Packages the producers load directly by bare specifier (`playwright`, `@playwright/test`,
// `postcss`) or by path (`node_modules/axe-core/axe.min.js`), resolved from the repository root.
export const PRODUCER_ROOT_PACKAGES = ["@playwright/test", "axe-core", "playwright", "postcss"];
const UI_WORKSPACE = "packages/keiko-ui";
const INTERNAL_SCOPE = "@oscharko-dev/";
const DEPENDENCY_SECTIONS = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
];
const TRANSITIVE_SECTIONS = ["dependencies", "optionalDependencies", "peerDependencies"];

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    // Code-unit order: a locale-aware comparator would make the hash depend on the host locale.
    const keys = Object.keys(value).sort(compareStrings);
    const members = keys.map((key) => JSON.stringify(key) + ":" + canonicalJson(value[key]));
    return `{${members.join(",")}}`;
  }
  return JSON.stringify(value);
}

// Keiko's own release version and its internal package specifiers move with every release and no
// stylesheet, fixture, capture or producer reads them (README "rebind without rerun" rule).
function withoutInternalVersions(manifest) {
  const projected = { ...manifest };
  delete projected.version;
  for (const section of DEPENDENCY_SECTIONS) {
    const declared = manifest[section];
    if (declared === undefined) continue;
    projected[section] = Object.fromEntries(
      Object.entries(declared).filter(([name]) => !name.startsWith(INTERNAL_SCOPE)),
    );
  }
  return projected;
}

export function uiManifestProjection(text) {
  return canonicalJson(withoutInternalVersions(JSON.parse(text)));
}

// Node resolution over a lockfile v3 `packages` map: the nearest `node_modules/<name>` walking up
// from the requiring package's location. A workspace link resolves to its workspace entry.
function resolveLockPath(packages, fromPath, name) {
  let base = fromPath;
  for (;;) {
    const candidate = base === "" ? `node_modules/${name}` : `${base}/node_modules/${name}`;
    const entry = packages[candidate];
    if (entry !== undefined) return entry.link === true ? entry.resolved : candidate;
    if (base === "") return undefined;
    const nested = base.lastIndexOf("/node_modules/");
    base = nested === -1 ? "" : base.slice(0, nested);
  }
}

function closureRecord(path, entry) {
  if (!path.includes("node_modules/")) return { path, manifest: withoutInternalVersions(entry) };
  // `resolved` binds a git or tarball dependency that carries no integrity.
  return {
    path,
    version: entry.version,
    integrity: entry.integrity ?? null,
    resolved: entry.resolved ?? null,
  };
}

function sectionsOf(path) {
  return path === UI_WORKSPACE ? DEPENDENCY_SECTIONS : TRANSITIVE_SECTIONS;
}

// npm installs required and non-optional peer edges; an optional dependency (a platform binary of
// another OS) or an optional peer may be absent from the resolved tree without a defect.
function isOptionalEdge(entry, section, name) {
  if (section === "optionalDependencies") return true;
  if (section === "peerDependencies") return entry.peerDependenciesMeta?.[name]?.optional === true;
  return false;
}

// The resolved closure of the UI workspace (its build and test toolchain included) and of the
// producers' own packages. A missing required package fails closed: the proof would otherwise
// be bound to a toolchain this checkout cannot name.
function rootPaths(packages) {
  return [
    UI_WORKSPACE,
    ...PRODUCER_ROOT_PACKAGES.map((name) => {
      const path = resolveLockPath(packages, "", name);
      if (path === undefined)
        throw new Error(`render closure: ${name} is not in package-lock.json`);
      return path;
    }),
  ];
}

// Every resolved package one entry requires; an absent optional edge is skipped.
function requiredPaths(packages, path, entry) {
  const paths = [];
  for (const section of sectionsOf(path)) {
    for (const name of Object.keys(entry[section] ?? {})) {
      const resolved = resolveLockPath(packages, path, name);
      if (resolved !== undefined) paths.push(resolved);
      else if (!isOptionalEdge(entry, section, name)) {
        throw new Error(`render closure: ${path} requires ${name}, which does not resolve`);
      }
    }
  }
  return paths;
}

export function renderClosureProjection(text) {
  const { packages } = JSON.parse(text);
  const pending = rootPaths(packages);
  const seen = new Map();
  while (pending.length > 0) {
    const path = pending.pop();
    if (seen.has(path)) continue;
    const entry = packages[path];
    if (entry === undefined) throw new Error(`render closure: ${path} is not in package-lock.json`);
    seen.set(path, closureRecord(path, entry));
    pending.push(...requiredPaths(packages, path, entry));
  }
  return canonicalJson([...seen.keys()].sort(compareStrings).map((path) => seen.get(path)));
}

export function designEvidenceSourceHashes(root) {
  return sourcePaths.map((path) => {
    const bytes = readFileSync(resolve(root, path));
    const projection = MANIFEST_PROJECTIONS[path];
    return {
      path,
      sha256: createHash("sha256")
        .update(projection === undefined ? bytes : projection(bytes.toString("utf8")))
        .digest("hex"),
    };
  });
}
