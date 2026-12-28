import { isDeepStrictEqual } from "node:util";
import { reviewedRelease } from "./coding-runtime-releases.mjs";
import { versionedManifest, versionedSource } from "./set-version.mjs";

const RUNTIME = /^@oscharko-dev\/keiko-coding-runtime-(?:darwin-(?:arm64|x64)|win32-x64)$/u;
const FIELDS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];

export function selectedRuntime(before, candidate, catalog) {
  const pins = Object.entries(before.optionalDependencies ?? {}).filter(([name]) =>
    RUNTIME.test(name),
  );
  const changed = pins.filter(([name, value]) => candidate.optionalDependencies?.[name] !== value);
  if (!changed.length) return [];
  const version = candidate.optionalDependencies?.[changed[0][0]];
  if (pins.length !== 3 || changed.length !== pins.length) throw new Error("package.json");
  const reviewed = reviewedRelease(catalog, version);
  return pins.map(([name]) => {
    const entry = reviewed.find((item) => item.name === name);
    if (candidate.optionalDependencies[name] !== version || entry?.provenance !== "compiled") {
      throw new Error("package.json");
    }
    return { name, version, integrity: entry.integrity };
  });
}

function updatePins(root, runtime) {
  for (const { name, version } of runtime) root.optionalDependencies[name] = version;
}

function stamp(entry, names, version) {
  if (entry.version) entry.version = version;
  for (const field of FIELDS) {
    for (const name of Object.keys(entry[field] ?? {})) {
      if (names.includes(name)) entry[field][name] = version;
    }
  }
}

export function versionedLock(text, names, version, runtime) {
  const lock = JSON.parse(text);
  lock.version = version;
  for (const [path, entry] of Object.entries(lock.packages)) {
    if (path === "" || /^packages\/[^/]+$/u.test(path)) stamp(entry, names, version);
  }
  updatePins(lock.packages[""], runtime);
  for (const { name, version: pin, integrity } of runtime) {
    const entry = lock.packages[`node_modules/${name}`];
    const tarball = `${name.split("/")[1]}-${pin}.tgz`;
    entry.version = pin;
    entry.integrity = integrity;
    entry.resolved = `https://registry.npmjs.org/${name}/-/${tarball}`;
  }
  return `${JSON.stringify(lock, null, 2)}\n`;
}

export function expectedProductFiles({ before, names, version, runtime, manifests, sources = [] }) {
  const files = new Map();
  for (const path of manifests) {
    const manifest = JSON.parse(versionedManifest(before(path), names, version));
    if (path === "package.json") updatePins(manifest, runtime);
    files.set(path, `${JSON.stringify(manifest, null, 2)}\n`);
  }
  for (const path of sources) files.set(path, versionedSource(before(path), version));
  return files;
}

export function releaseCatalog(before, after, version) {
  const previous = JSON.parse(before);
  const next = JSON.parse(after);
  const added = next.entries?.pop();
  const prior = previous.entries.at(-1);
  const controlled = [
    "packageName",
    "distTag",
    "registry",
    "publishGates",
    "portableRuntimeArtifactContract",
  ];
  if (!controlled.every((key) => isDeepStrictEqual(added?.[key], prior[key]))) return false;
  return (
    added?.packageVersion === version &&
    added.releaseTag === `v${version}` &&
    isDeepStrictEqual(previous, next)
  );
}
