// Classifies one folder a person chose (#3618), for the guided update (#3619) and repair (#3620).
//
// The folder is recognised by fixed files inside it, never by listing it: a Keiko checkout, an npm
// package root (in a project or under a global npm prefix), a project that has Keiko installed, a
// folder with Keiko commands (an npm global prefix or `node_modules/.bin`), or a portable install
// root. Anything else is `unrecognized`. The result has the inventory's entry shape plus the folder
// layout, whose label and next step replace the inventory's words for where an install was found.
// A path given here is a location to look at, never update or repair authority: the later tasks
// attest it themselves.

import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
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
  foldsCase,
  packageCandidate,
  pathApiFor,
  readPackageManifest,
} from "./install-inventory-package.js";
import { hasShim, isNodeModulesBin, packageRootForShimFolder } from "./install-inventory-path.js";
import {
  installFolderLabel,
  installFolderRecommendation,
  type InstallFolderLayout,
} from "./install-inventory-text.js";
import { hasBuiltKeikoLayout } from "./install-layout.js";
import {
  PACKAGE_NAME,
  layoutFor,
  parseWindowsGenerationBinding,
  targetForHost,
  type PortableLayout,
  type PortableTarget,
  type WindowsGenerationBinding,
} from "./portable-shared.js";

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

// npm puts a global package in `<prefix>/lib/node_modules` on POSIX and in `<prefix>\node_modules`
// beside the shims on Windows; anything else is a project's `node_modules`.
function installedPackageLayout(folder: string, platform: NodeJS.Platform): InstallFolderLayout {
  const api = pathApiFor(platform);
  const prefix = api.dirname(api.dirname(api.dirname(folder)));
  const globalPrefix =
    platform === "win32" ? hasShim(prefix, platform) : baseName(prefix, platform) === "lib";
  return globalPrefix ? "global-package" : "project";
}

function classified(
  layout: InstallFolderLayout,
  candidate: InstallCandidate | undefined,
): ClassifiedFolder | undefined {
  return candidate === undefined ? undefined : { layout, candidate };
}

const MAX_SETUP_MANIFEST_BYTES = 1 << 20;

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The app folder a parsed portable setup manifest names, or undefined when it names none. Schema 1
 * keeps the app in `<root>/app`; a Windows generation install (schema 2) keeps it under
 * `.portable/generations/<sha>`, as `layoutForSetupManifest` lays it out. A malformed generation
 * binding throws a `SyntaxError`: it is malformed input, like a manifest that is not JSON.
 */
export function setupManifestAppRoot(
  manifest: unknown,
  target: PortableTarget,
  layout: Pick<PortableLayout, "installRoot" | "appRoot">,
): string | undefined {
  if (!isRecord(manifest)) return undefined;
  if (manifest.schemaVersion === 1) return layout.appRoot;
  if (manifest.schemaVersion !== 2 || target !== "windows-x64") return undefined;
  let generation: WindowsGenerationBinding;
  try {
    generation = parseWindowsGenerationBinding(manifest.windowsGeneration);
  } catch (error) {
    throw new SyntaxError("portable setup manifest Windows generation binding is malformed", {
      cause: error,
    });
  }
  return join(layout.installRoot, ...generation.resourceRoot.split("/"), "app");
}

// The portable app folder, from the setup manifest read with a size bound. A manifest that cannot be
// read or names no app folder leaves the version unknown, which the inventory shows as ambiguous.
function portableAppRoot(
  target: PortableTarget,
  layout: PortableLayout,
  context: InstallInventoryScope,
): string | undefined {
  const file = layout.setupManifestPath;
  try {
    const stat = statSync(file);
    if (!stat.isFile() || stat.size > MAX_SETUP_MANIFEST_BYTES) return undefined;
    return setupManifestAppRoot(JSON.parse(readFileSync(file, "utf8")), target, layout);
  } catch (error) {
    context.readFailureLog.record("portable-setup-manifest", error, file);
    return undefined;
  }
}

function portableFolder(
  folder: string,
  context: InstallInventoryScope,
): ClassifiedFolder | undefined {
  const target = targetForHost(context.platform, context.arch);
  if (target === undefined) return undefined;
  const layout = layoutFor(target, folder);
  if (!existsSync(layout.setupManifestPath)) return undefined;
  const appRoot = portableAppRoot(target, layout, context);
  const manifest =
    appRoot === undefined
      ? undefined
      : readPackageManifest(appRoot, context.platform, context.readFailureLog);
  return classified("portable", {
    kind: "portable-registration",
    version: manifest?.kind === "readable" ? manifest.version : undefined,
    location: layout.installRoot,
    identity: canonicalIdentity(appRoot ?? layout.installRoot, context),
    finding: manifest?.kind === "damaged" ? "package-json-damaged" : undefined,
  });
}

function checkoutFolder(
  folder: string,
  context: InstallInventoryScope,
): ClassifiedFolder | undefined {
  const manifest = readPackageManifest(folder, context.platform, context.readFailureLog);
  if (manifest.kind !== "readable" || manifest.name !== PACKAGE_NAME) return undefined;
  if (!hasBuiltKeikoLayout(folder)) return undefined;
  return classified("checkout", packageCandidate({ kind: "project-build", root: folder, context }));
}

function unrecognized(folder: string, context: InstallInventoryScope): ClassifiedFolder {
  return {
    layout: "unrecognized",
    candidate: {
      kind: "path-shim",
      version: undefined,
      location: folder,
      identity: canonicalIdentity(folder, context),
      finding: "layout-unrecognized",
    },
  };
}

function shimFolder(folder: string, context: InstallInventoryScope): ClassifiedFolder | undefined {
  if (!hasShim(folder, context.platform)) return undefined;
  const root = packageRootForShimFolder(folder, context.platform, context.readFailureLog);
  if (!existsSync(root)) return unrecognized(folder, context);
  const layout = isNodeModulesBin(folder, context.platform) ? "project" : "shim-folder";
  return classified(layout, packageCandidate({ kind: "path-shim", root, context }));
}

function projectFolder(
  folder: string,
  context: InstallInventoryScope,
): ClassifiedFolder | undefined {
  const root = pathApiFor(context.platform).join(folder, "node_modules", "@oscharko-dev", "keiko");
  if (!existsSync(root)) return undefined;
  return classified("project", packageCandidate({ kind: "project-package", root, context }));
}

function classifyFolder(folder: string, context: InstallInventoryScope): ClassifiedFolder {
  if (isInstalledPackageRoot(folder, context.platform)) {
    return {
      layout: installedPackageLayout(folder, context.platform),
      candidate: packageCandidate({ kind: "project-package", root: folder, context }),
    };
  }
  // A Windows npm global prefix keeps its package in `node_modules` beside the shims, so a folder
  // with shims is a shim folder before it is a project.
  return (
    checkoutFolder(folder, context) ??
    shimFolder(folder, context) ??
    projectFolder(folder, context) ??
    portableFolder(folder, context) ??
    unrecognized(folder, context)
  );
}

// The folder's entry with the layout's label and next step, and the places that could not be read.
export type InstallFolderClassification = InstallInventoryEntry & {
  readonly layout: InstallFolderLayout;
  readonly readFailures: readonly InstallReadFailure[];
};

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
  const { layout, candidate } = classifyFolder(
    pathApiFor(context.platform).resolve(context.cwd, folder),
    scope,
  );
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
  return {
    ...entry,
    label: installFolderLabel(layout),
    recommendation: installFolderRecommendation(layout, entry.kind, entry.reason),
    layout,
    readFailures: scope.readFailureLog.failures(),
  };
}
