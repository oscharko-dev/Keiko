export const scope = "@oscharko-dev/";

export const explicitPrivateWorkspaceExclusions = new Map([
  [
    "@oscharko-dev/keiko-ui",
    "build-time UI workspace; the root package ships the static UI artifact under dist/ui",
  ],
  [
    "@oscharko-dev/keiko-editor",
    "build-time editor workspace excluded from the root runtime dependency closure (Issue #1191)",
  ],
  [
    "@oscharko-dev/keiko-connector-mcp",
    "independent MCP connector distribution; neither entry point is part of the root bundle",
  ],
  [
    "@oscharko-dev/keiko-ask-human",
    "Ask Human owner (ADR-0188); no product composition uses it yet, so it is not part of the root bundle",
  ],
]);

// Platform coding-runtime packages (#3577). They share the scope but are not workspaces: each is
// published on its own, carries one platform's OpenCode executable and native helper (~75 MB
// packed), and is selected by npm through its os/cpu fields. They are therefore optional, never
// bundled into the main tarball, and pinned to their own exact version, which moves only when the
// runtime itself changes and not with the product version.
export const platformRuntimePackagePrefix = `${scope}keiko-coding-runtime-`;

/**
 * Keiko portable target -> the npm `os`/`cpu` pair and package suffix npm selects a host by. The
 * one list of platform runtime packages: the builder names its packages from it, and the publish
 * gate requires the main package to declare every one of them, because a missing entry would
 * silently take the coding runtime away from every npm installation on that platform.
 */
export const platformRuntimePackages = Object.freeze({
  "macos-arm64": Object.freeze({ cpu: "arm64", os: "darwin", suffix: "darwin-arm64" }),
  "macos-x64": Object.freeze({ cpu: "x64", os: "darwin", suffix: "darwin-x64" }),
  // #4068: first published on 2026-11-20; the root package declares it like the macOS packages.
  // A future target may again wait for its first publication with `firstPublication: "pending"`.
  "windows-x64": Object.freeze({ cpu: "x64", os: "win32", suffix: "win32-x64" }),
});

export function platformRuntimePackageName(target) {
  const entry = platformRuntimePackages[target];
  if (entry === undefined) throw new TypeError(`unsupported npm runtime package target: ${target}`);
  return `${platformRuntimePackagePrefix}${entry.suffix}`;
}

/**
 * Splits a platform table into the packages the root manifest must declare and the approved ones
 * whose first version is not yet on the registry (`firstPublication: "pending"`).
 */
export function platformRuntimePackageNamesByPublication(packages) {
  const names = { required: [], pending: [] };
  for (const entry of Object.values(packages)) {
    const name = `${platformRuntimePackagePrefix}${entry.suffix}`;
    (entry.firstPublication === "pending" ? names.pending : names.required).push(name);
  }
  return names;
}

const namesByPublication = platformRuntimePackageNamesByPublication(platformRuntimePackages);

export const requiredPlatformRuntimePackageNames = Object.freeze(namesByPublication.required);

/** Approved packages whose first version is not yet on the registry; the main package omits them. */
export const pendingPlatformRuntimePackageNames = Object.freeze(namesByPublication.pending);

/** Platform packages a release must declare, including new compiled targets unless pending. */
export function missingPlatformRuntimePackageNames(
  declaredNames,
  expectedNames = requiredPlatformRuntimePackageNames,
  pendingNames = pendingPlatformRuntimePackageNames,
) {
  return [...expectedNames].filter(
    (name) => !declaredNames.has(name) && !pendingNames.includes(name),
  );
}

export function isPlatformRuntimePackage(name) {
  return typeof name === "string" && name.startsWith(platformRuntimePackagePrefix);
}

/** The root manifest's platform runtime entries, across every dependency field. */
export function platformRuntimeDependencyEntries(manifest) {
  const entries = [];
  for (const field of ["dependencies", "peerDependencies", "optionalDependencies"]) {
    const deps = manifest?.[field];
    if (deps === null || typeof deps !== "object" || Array.isArray(deps)) continue;
    for (const [name, specifier] of Object.entries(deps)) {
      if (isPlatformRuntimePackage(name)) entries.push({ field, name, specifier });
    }
  }
  return entries;
}

export function internalDependencyEntries(manifest) {
  const entries = [];
  for (const field of ["dependencies", "peerDependencies", "optionalDependencies"]) {
    const deps = manifest[field];
    if (deps === undefined) continue;
    if (deps === null || typeof deps !== "object" || Array.isArray(deps)) {
      entries.push({
        field,
        malformed: true,
        name: undefined,
        specifier: undefined,
      });
      continue;
    }
    for (const [name, specifier] of Object.entries(deps)) {
      if (name.startsWith(scope) && !isPlatformRuntimePackage(name)) {
        entries.push({ field, malformed: false, name, specifier });
      }
    }
  }
  return entries;
}
