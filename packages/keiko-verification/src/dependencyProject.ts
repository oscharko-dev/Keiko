// What an install for the native runtime's own shell on this host refuses before npm runs (#4522),
// beyond the governed verifier's own refusals (ADR-0043 D17). The shell runs the project's check
// itself with whatever tree the install leaves, so an install that could only leave an incomplete
// tree is refused with its own closed reason:
//
// - `install-scripts-required`: the project's own manifest, or a workspace member's, names an
//   install lifecycle script (`preinstall`, `install`, `postinstall`), or the package holds a
//   `binding.gyp`, for which npm runs `node-gyp rebuild` as its install script unless the manifest
//   sets `gypfile: false`. The install never runs one (`--ignore-scripts`), so a fresh tree would
//   lack what that script produces. `prepare` is not one: it readies a package for publishing or
//   hooks, not its installed dependencies. A tree this process installed earlier is refreshed
//   without this refusal; a tree it did not install is never touched at all (`dependencies.ts`).
//   The install scripts of the project's dependencies are not refused: many packages declare one
//   they work without (esbuild checks its binary), and refusing them would refuse most projects. A
//   dependency that needs its script is left incomplete, its check then fails in the shell, and
//   nothing is reported as verified (ADR-0043 D17).
//
// Both consumers check the package declarations recorded in the lockfile. An npm install
// would otherwise resolve changed declarations again instead of using the reviewed pins.
// The caller reads and parses each file within the existing caps.

import { Minimatch } from "minimatch";

export function isLockfileInstallLocation(location: string): boolean {
  return /(?:^|\/)node_modules\//u.test(location);
}

const INSTALL_LIFECYCLE_SCRIPTS: readonly string[] = ["preinstall", "install", "postinstall"];
// The manifest sections npm records on a package's own lockfile entry.
const RECORDED_SECTIONS: readonly string[] = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
];

export interface HostShellProject {
  /** Each package of the project by its lockfile location: "" for the root, "packages/a" for a member. */
  readonly manifests: ReadonlyMap<string, Readonly<Record<string, unknown>>>;
  /** The packages, by the same locations, whose folder holds a `binding.gyp`. */
  readonly gypfiles: ReadonlySet<string>;
  /** Whether the folder already holds an installed tree (`node_modules`). */
  readonly treePresent: boolean;
}

function isPlainObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function declaresInstallScript(manifest: Readonly<Record<string, unknown>>): boolean {
  const scripts = manifest.scripts;
  if (!isPlainObject(scripts)) return false;
  return INSTALL_LIFECYCLE_SCRIPTS.some((name) => {
    const script = scripts[name];
    return typeof script === "string" && script.trim() !== "";
  });
}

// npm gives a package with a `binding.gyp` the install script `node-gyp rebuild` unless its
// manifest opts out with `gypfile: false`.
function hasImplicitInstallScript(
  manifest: Readonly<Record<string, unknown>>,
  hasGypfile: boolean,
): boolean {
  return hasGypfile && manifest.gypfile !== false;
}

// An absent section and an empty one record the same: nothing declared.
function sectionEntries(section: unknown): readonly (readonly [string, unknown])[] | undefined {
  if (section === undefined) return [];
  return isPlainObject(section) ? Object.entries(section) : undefined;
}

function sameSection(declared: unknown, recorded: unknown): boolean {
  const left = sectionEntries(declared);
  const right = sectionEntries(recorded);
  if (left === undefined || right?.length !== left.length) return false;
  const recordedByName = new Map(right);
  return left.every(([name, specifier]) => recordedByName.get(name) === specifier);
}

function entryRecordsManifest(
  manifest: Readonly<Record<string, unknown>>,
  entry: unknown,
): boolean {
  return (
    isPlainObject(entry) &&
    RECORDED_SECTIONS.every((section) => sameSection(manifest[section], entry[section]))
  );
}

function workspacePatterns(value: unknown): readonly string[] | undefined {
  if (value === undefined) return [];
  return Array.isArray(value) && value.every((part: unknown) => typeof part === "string")
    ? value
    : undefined;
}

// npm matches pattern strings before walking folders. A later positive pattern can lift
// an earlier exclusion. The trailing slash is part of that pattern-string decision.
function effectiveWorkspacePatterns(patterns: readonly string[]): {
  readonly positive: readonly string[];
  readonly excluded: readonly string[];
} {
  const included: string[] = [];
  const excluded: Minimatch[] = [];
  for (const raw of patterns) {
    const negations = /^!+/u.exec(raw)?.[0].length ?? 0;
    const pattern = raw.slice(negations).replace(/^\.?\/+/, "");
    if (negations % 2 === 1) {
      excluded.push(new Minimatch(pattern));
    } else {
      included.push(pattern);
      for (const [index, exclusion] of excluded.entries()) {
        if (exclusion.match(pattern)) excluded.splice(index, 1);
      }
    }
  }
  return {
    positive: included.filter((pattern) => !excluded.some((exclusion) => exclusion.match(pattern))),
    excluded: excluded.map((exclusion) => exclusion.pattern),
  };
}

// The source walk deliberately over-approximates npm. Resolve the discovered locations
// under npm's folder glob, ignores and case-sensitive final ordering before comparing pins.
function includedWorkspace(patterns: readonly string[]): (location: string) => boolean {
  const { positive, excluded } = effectiveWorkspacePatterns(patterns);
  const nocase = process.platform === "darwin" || process.platform === "win32";
  const globOptions = { nocase, nocomment: true, nonegate: true, optimizationLevel: 2 };
  const discover = positive.map(
    (pattern) =>
      new Minimatch(pattern.endsWith("/") ? pattern : `${pattern}/`, {
        ...globOptions,
        nocaseMagicOnly: nocase,
        windowsPathsNoEscape: true,
      }),
  );
  const ordered = positive.map(
    (pattern) => new Minimatch(pattern, { partial: true, windowsPathsNoEscape: true }),
  );
  const ignore = ["**/node_modules/**", ...excluded].map(
    (pattern) => new Minimatch(pattern, { ...globOptions, dot: true }),
  );
  return (location): boolean => {
    const directory = `${location}/`;
    return (
      discover.some((matcher) => matcher.match(directory)) &&
      ordered.some((matcher) => matcher.match(location)) &&
      !ignore.some((matcher) => matcher.match(location) || matcher.match(directory))
    );
  };
}

function matchingWorkspacePatterns(
  decl: Readonly<Record<string, unknown>> | undefined,
  record: unknown,
): readonly string[] | undefined {
  if (decl === undefined || !isPlainObject(record)) return undefined;
  const declared = workspacePatterns(decl.workspaces);
  const recorded = workspacePatterns(record.workspaces);
  if (declared === undefined || recorded?.length !== declared.length) return undefined;
  return declared.every((pattern, index) => pattern === recorded[index]) ? declared : undefined;
}

// The root and included workspace members must be recorded at their npm locations.
export function lockfileMatchesManifests(
  lockfile: Readonly<Record<string, unknown>> | undefined,
  manifests: HostShellProject["manifests"],
): boolean {
  if (lockfile === undefined) return true;
  const packages = lockfile.packages;
  if (!isPlainObject(packages)) return false;
  const patterns = matchingWorkspacePatterns(manifests.get(""), packages[""]);
  if (patterns === undefined) return false;
  const includes = includedWorkspace(patterns);
  const recordedLocations = new Set<string>();
  for (const [location, manifest] of manifests) {
    if (location !== "" && !includes(location)) continue;
    if (!Object.hasOwn(packages, location) || !entryRecordsManifest(manifest, packages[location])) {
      return false;
    }
    recordedLocations.add(location);
  }
  return Object.keys(packages).every(
    (location) => isLockfileInstallLocation(location) || recordedLocations.has(location),
  );
}

export function hostShellRefusal(
  project: HostShellProject,
): "install-scripts-required" | undefined {
  if (project.treePresent) return undefined;
  for (const [location, manifest] of project.manifests) {
    if (
      declaresInstallScript(manifest) ||
      hasImplicitInstallScript(manifest, project.gypfiles.has(location))
    ) {
      return "install-scripts-required";
    }
  }
  return undefined;
}
