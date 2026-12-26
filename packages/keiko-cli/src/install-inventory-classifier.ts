// Classifies one folder a person chose (#3618), for the guided update (#3619) and repair (#3620).
//
// Fixed files in or beside the folder identify the layout without listing the folder: a Keiko checkout, an npm
// package root (in a project or under a global npm prefix), a project that has Keiko installed, a
// folder with Keiko commands (a Windows npm global prefix, a POSIX `<prefix>/bin` or
// `node_modules/.bin`), a POSIX npm global prefix, or a portable install root or its app folder.
// Keiko's package in `node_modules` with no sign of how it was installed is `unknown-package`;
// anything else, an unpacked package elsewhere included, is `unrecognized`. The result has the inventory's entry shape plus the folder
// layout, whose label and next step replace the inventory's words for where an install was found.
// A path given here is a location to look at, never update or repair authority: the later tasks
// attest it themselves.

import { isProductVersion } from "@oscharko-dev/keiko-contracts/runtime/version";
import {
  entryFor,
  newestComparableVersions,
  type InstallCandidate,
  type InstallInventoryContext,
  type InstallInventoryEntry,
  type InstallInventoryScope,
} from "./install-inventory.js";
import {
  createInstallReadFailureLog,
  type InstallReadFailure,
} from "./install-inventory-failures.js";
import {
  canonicalIdentity,
  checkoutCandidate,
  foldsCase,
  isExistingDirectory,
  packageCandidate,
  pathApiFor,
  probeInventoryPath,
} from "./install-inventory-package.js";
import {
  fileOrLinkProbe,
  hasShim,
  packageForShimFolder,
  packageInstallType,
  resolvePathFolder,
  type PackageInstallType,
} from "./install-inventory-path.js";
import { portableRootCandidate } from "./install-inventory-portable.js";
import {
  installFolderLabel,
  installFolderRecommendation,
  type InstallFolderLayout,
} from "./install-inventory-text.js";

interface ClassifiedFolder {
  readonly layout: InstallFolderLayout;
  readonly candidate: InstallCandidate;
}

function baseName(path: string, platform: NodeJS.Platform): string {
  const name = pathApiFor(platform).basename(path);
  return foldsCase(platform) ? name.toLowerCase() : name;
}

function isInstalledPackageRoot(folder: string, platform: NodeJS.Platform): boolean {
  const api = pathApiFor(platform);
  const scope = api.dirname(folder);
  return (
    baseName(folder, platform) === "keiko" &&
    baseName(scope, platform) === "@oscharko-dev" &&
    baseName(api.dirname(scope), platform) === "node_modules"
  );
}

// Keiko's package without a sign of how it was installed, for example in a global npm folder whose
// commands are gone. Its own finding wins; otherwise the reason is `layout-unrecognized`.
function unknownPackage(
  root: string,
  context: InstallInventoryScope,
  kind: "project-package" | "path-shim" = "project-package",
): ClassifiedFolder {
  const candidate = packageCandidate({ kind, root, context });
  return classified("unknown-package", {
    ...candidate,
    finding: candidate.finding ?? "layout-unrecognized",
  });
}

const PACKAGE_LAYOUTS = {
  global: "global-package",
  project: "project",
} as const satisfies Record<Exclude<PackageInstallType, "unknown">, InstallFolderLayout>;

const SHIM_LAYOUTS = {
  global: "shim-folder",
  project: "project",
} as const satisfies Record<Exclude<PackageInstallType, "unknown">, InstallFolderLayout>;

// Keiko's package at `root`, by how npm installed it (`packageInstallType` decides that for every
// entry point, the PATH scan included).
function installedPackage(root: string, context: InstallInventoryScope): ClassifiedFolder {
  const installType = packageInstallType(root, context.platform, context.readFailureLog);
  if (installType === "unknown") return unknownPackage(root, context);
  return classified(
    PACKAGE_LAYOUTS[installType],
    packageCandidate({ kind: "project-package", root, context }),
  );
}

function classified(layout: InstallFolderLayout, candidate: InstallCandidate): ClassifiedFolder {
  return { layout, candidate };
}

// The portable roots a folder can belong to: the folder itself, or, for its app folder, the root
// one level up (`<root>/app`) or four levels up (`<root>/.portable/generations/<sha>/app`).
function portableRootsFor(folder: string, platform: NodeJS.Platform): readonly string[] {
  const api = pathApiFor(platform);
  const parent = api.dirname(folder);
  return [folder, parent, api.dirname(api.dirname(api.dirname(parent)))];
}

function possiblePortableApp(
  folder: string,
  candidate: InstallCandidate,
  context: InstallInventoryScope,
): boolean {
  const root = candidate.location;
  if (root === undefined || candidate.version !== undefined || candidate.finding !== undefined)
    return false;
  if (candidate.identity !== canonicalIdentity(root, context)) return false;
  const api = pathApiFor(context.platform);
  const relative = api.relative(root, folder).split(api.sep).join("/");
  const position = foldsCase(context.platform) ? relative.toLowerCase() : relative;
  if (context.platform === "darwin") return position === "contents/resources/app";
  if (position === "app") return true;
  return (
    context.platform === "win32" && /^\.portable\/generations\/[a-f0-9]{64}\/app$/u.test(position)
  );
}

// The folder a running portable Keiko reports is its app folder, so that folder is the portable
// install too. A readable manifest must name the app; when the manifest is damaged, the
// expected layout position is enough to report an unknown version without attesting the root.
function portableFolder(
  folder: string,
  context: InstallInventoryScope,
): ClassifiedFolder | undefined {
  const appIdentity = canonicalIdentity(folder, context);
  for (const [index, root] of portableRootsFor(folder, context.platform).entries()) {
    const candidate = portableRootCandidate(root, context, { kind: "portable-registration" });
    if (
      candidate !== undefined &&
      (index === 0 ||
        candidate.identity === appIdentity ||
        possiblePortableApp(folder, candidate, context))
    ) {
      return classified("portable", candidate);
    }
  }
  return undefined;
}

function checkoutFolder(
  folder: string,
  context: InstallInventoryScope,
): ClassifiedFolder | undefined {
  const candidate = checkoutCandidate(folder, context);
  return candidate === undefined ? undefined : classified("checkout", candidate);
}

function unrecognized(folder: string, context: InstallInventoryScope): ClassifiedFolder {
  return {
    layout: "unrecognized",
    candidate: {
      kind: "path-shim",
      version: undefined,
      location: folder,
      identity: canonicalIdentity(folder, context),
      finding:
        context.readFailureLog.failures().length > 0 ? "version-unreadable" : "layout-unrecognized",
    },
  };
}

// A folder with shims but without the npm package behind them is left to the next classifier. A
// chosen folder counts a dangling command link too: npm's POSIX command is a link into the package,
// and a half-installed package leaves it dangling. (A shell skips such a link, so the PATH scan
// does not count it.)
function shimFolder(folder: string, context: InstallInventoryScope): ClassifiedFolder | undefined {
  if (!hasShim(folder, context.platform, fileOrLinkProbe(context.readFailureLog))) return undefined;
  const found = packageForShimFolder(folder, context.platform, context.readFailureLog);
  if (
    found === undefined ||
    probeInventoryPath(found.root, context.readFailureLog).kind !== "present"
  )
    return undefined;
  if (found.installType === "unknown") return unknownPackage(found.root, context, "path-shim");
  return classified(
    SHIM_LAYOUTS[found.installType],
    packageCandidate({ kind: "path-shim", root: found.root, context }),
  );
}

// On POSIX the npm global prefix the troubleshooting page names holds the package in
// `lib/node_modules` and the commands in `bin`; on Windows it is a shim folder.
function globalPrefixFolder(
  folder: string,
  context: InstallInventoryScope,
): ClassifiedFolder | undefined {
  if (context.platform === "win32") return undefined;
  const root = pathApiFor(context.platform).join(
    folder,
    "lib",
    "node_modules",
    "@oscharko-dev",
    "keiko",
  );
  if (probeInventoryPath(root, context.readFailureLog).kind !== "present") return undefined;
  // Without npm's command in `bin`, for example after an interrupted uninstall, it is no sure
  // prefix, and when `lib` is a project of its own, its package says nothing about the folder above.
  const installType = packageInstallType(root, context.platform, context.readFailureLog);
  if (installType === "project") return undefined;
  if (installType === "unknown") return unknownPackage(root, context);
  return classified("global-package", packageCandidate({ kind: "project-package", root, context }));
}

function projectFolder(
  folder: string,
  context: InstallInventoryScope,
): ClassifiedFolder | undefined {
  const root = pathApiFor(context.platform).join(folder, "node_modules", "@oscharko-dev", "keiko");
  return probeInventoryPath(root, context.readFailureLog).kind === "present"
    ? installedPackage(root, context)
    : undefined;
}

function classifyFolder(folder: string, context: InstallInventoryScope): ClassifiedFolder {
  if (
    isInstalledPackageRoot(folder, context.platform) &&
    isExistingDirectory(folder, context.readFailureLog)
  ) {
    return installedPackage(folder, context);
  }
  // The setup manifest is a more specific signal than a shim name, so a portable root, whose
  // launcher `Keiko.exe` looks like a shim on Windows, is recognised before a shim folder. A Windows
  // npm global prefix keeps its package in `node_modules` beside the shims, so a folder with shims
  // is a shim folder before it is a project.
  return (
    checkoutFolder(folder, context) ??
    portableFolder(folder, context) ??
    shimFolder(folder, context) ??
    globalPrefixFolder(folder, context) ??
    projectFolder(folder, context) ??
    unrecognized(folder, context)
  );
}

// The folder's entry with the layout's label and next step, and the places that could not be read.
export type InstallFolderClassification = InstallInventoryEntry & {
  readonly layout: InstallFolderLayout;
  readonly readFailures: readonly InstallReadFailure[];
};

// Windows resolves the whole spelling; elsewhere a relative folder is only joined, so that a `..`
// behind a link keeps the meaning the system gives it.
function absoluteSpelling(folder: string, context: InstallInventoryContext): string {
  const api = pathApiFor(context.platform);
  if (context.platform === "win32") return api.resolve(context.cwd, folder);
  return api.isAbsolute(folder) ? folder : `${context.cwd}${api.sep}${folder}`;
}

/**
 * Classifies the Keiko install in `folder`. Freshness is judged against `referenceVersion`
 * (by default the running Keiko's version) and the folder's own version, by the inventory's rule: a
 * release is compared with releases only, so a release is `stale` only when the reference is a
 * newer release, and a prerelease is `stale` when the reference is any newer version. A reference
 * that is not a product version leaves freshness unknown (`version-unreadable`).
 */
export function classifyInstallFolder(
  folder: string,
  context: InstallInventoryContext,
  referenceVersion: string = context.runningVersion,
): InstallFolderClassification {
  const scope: InstallInventoryScope = {
    ...context,
    readFailureLog: createInstallReadFailureLog(),
  };
  const api = pathApiFor(context.platform);
  const spelling = absoluteSpelling(folder, context);
  const resolved = resolvePathFolder(spelling, scope);
  const { layout, candidate } =
    resolved === undefined
      ? unrecognized(spelling, scope)
      : classifyFolder(api.resolve(context.cwd, resolved), scope);
  const reference: InstallCandidate = {
    kind: "running-entry",
    version: referenceVersion,
    location: undefined,
    identity: undefined,
    finding: undefined,
  };
  const newest = isProductVersion(referenceVersion)
    ? newestComparableVersions([candidate, reference])
    : { newest: undefined, newestRelease: undefined };
  const entry = entryFor(candidate, newest);
  const invalidComparison = isProductVersion(entry.version) && !isProductVersion(referenceVersion);
  return {
    ...entry,
    label: installFolderLabel(layout),
    recommendation:
      entry.reason === "version-unreadable" && invalidComparison
        ? "Use a Keiko release or prerelease version as the comparison."
        : installFolderRecommendation(layout, entry.kind, entry.reason, referenceVersion),
    layout,
    readFailures: scope.readFailureLog.failures(),
  };
}
