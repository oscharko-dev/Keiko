// Classifies one folder a person chose (#3618), for the guided update (#3619) and repair (#3620).
//
// The folder is recognised by fixed files inside it, never by listing it: a Keiko checkout, an npm
// package root, a project that has Keiko installed, a folder with Keiko shims (an npm global
// prefix or `node_modules/.bin`), or a portable install root. Anything else is
// `layout-unrecognized`. The result has the inventory's entry shape. A path given here is a
// location to look at, never update or repair authority: the later tasks attest it themselves.

import { existsSync } from "node:fs";
import {
  entryFor,
  newestComparableVersion,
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
import { packageRootForShimFolder, shimNamesFor } from "./install-inventory-path.js";
import { hasBuiltKeikoLayout } from "./install-layout.js";
import { PACKAGE_NAME, layoutFor, targetForHost } from "./portable-shared.js";

function isInstalledPackageRoot(folder: string, platform: NodeJS.Platform): boolean {
  const api = pathApiFor(platform);
  const name = (path: string): string =>
    foldsCase(platform) ? api.basename(path).toLowerCase() : api.basename(path);
  const scope = api.dirname(folder);
  return (
    name(folder) === "keiko" &&
    name(scope) === "@oscharko-dev" &&
    name(api.dirname(scope)) === "node_modules"
  );
}

function portableCandidate(
  folder: string,
  context: InstallInventoryScope,
): InstallCandidate | undefined {
  const target = targetForHost(context.platform, context.arch);
  if (target === undefined) return undefined;
  const layout = layoutFor(target, folder);
  if (!existsSync(layout.setupManifestPath)) return undefined;
  const manifest = readPackageManifest(layout.appRoot, context.platform, context.readFailureLog);
  return {
    kind: "portable-registration",
    version: manifest.kind === "readable" ? manifest.version : undefined,
    location: layout.installRoot,
    identity: canonicalIdentity(layout.installRoot, context),
    finding: manifest.kind === "damaged" ? "package-json-damaged" : undefined,
  };
}

function checkoutCandidate(
  folder: string,
  context: InstallInventoryScope,
): InstallCandidate | undefined {
  const manifest = readPackageManifest(folder, context.platform, context.readFailureLog);
  if (manifest.kind !== "readable" || manifest.name !== PACKAGE_NAME) return undefined;
  if (!hasBuiltKeikoLayout(folder)) return undefined;
  return packageCandidate({ kind: "project-build", root: folder, context });
}

function shimFolderCandidate(
  folder: string,
  context: InstallInventoryScope,
): InstallCandidate | undefined {
  const api = pathApiFor(context.platform);
  const hasShim = shimNamesFor(context.platform).some((name) => existsSync(api.join(folder, name)));
  if (!hasShim) return undefined;
  const root = packageRootForShimFolder(folder, context.platform, context.readFailureLog);
  if (!existsSync(root)) return unrecognized(folder, context);
  return packageCandidate({ kind: "path-shim", root, context });
}

function unrecognized(folder: string, context: InstallInventoryScope): InstallCandidate {
  return {
    kind: "path-shim",
    version: undefined,
    location: folder,
    identity: canonicalIdentity(folder, context),
    finding: "layout-unrecognized",
  };
}

function candidateForFolder(folder: string, context: InstallInventoryScope): InstallCandidate {
  if (isInstalledPackageRoot(folder, context.platform)) {
    return packageCandidate({ kind: "project-package", root: folder, context });
  }
  const projectRoot = pathApiFor(context.platform).join(
    folder,
    "node_modules",
    "@oscharko-dev",
    "keiko",
  );
  // A Windows npm global prefix keeps its package in `node_modules` beside the shims, so a folder
  // with shims is a shim folder before it is a project.
  return (
    checkoutCandidate(folder, context) ??
    shimFolderCandidate(folder, context) ??
    (existsSync(projectRoot)
      ? packageCandidate({ kind: "project-package", root: projectRoot, context })
      : undefined) ??
    portableCandidate(folder, context) ??
    unrecognized(folder, context)
  );
}

// The folder's entry, and the places in it that could not be read.
export type InstallFolderClassification = InstallInventoryEntry & {
  readonly readFailures: readonly InstallReadFailure[];
};

/**
 * Classifies the Keiko install in `folder`. Freshness is judged against `referenceVersion`
 * (by default the running Keiko's version) and the folder's own version: an install is `stale`
 * only when its readable version is strictly lower than the reference.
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
  const candidate = candidateForFolder(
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
  return {
    ...entryFor(candidate, newestComparableVersion([candidate, reference])),
    readFailures: scope.readFailureLog.failures(),
  };
}
