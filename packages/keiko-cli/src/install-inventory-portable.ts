// Portable install roots of the install inventory (#3618), recognised by their setup manifest.
//
// The folder classifier and a portable root on PATH read a root the same way: the setup manifest,
// with a size bound, names the app folder, and the app's `package.json` gives the version. A
// registered portable install is attested by `keiko repair`'s own check instead (see
// `install-inventory-sources.ts`); this reader is for a folder nobody registered.

import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type {
  InstallCandidate,
  InstallFindingReason,
  InstallInventoryKind,
  InstallInventoryScope,
  PathRole,
} from "./install-inventory.js";
import {
  canonicalIdentity,
  readPackageManifest,
  type PackageManifest,
} from "./install-inventory-package.js";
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

export const MAX_SETUP_MANIFEST_BYTES = 1 << 20;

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

// The app folder from the setup manifest. A manifest that is too large, not a file, cannot be read
// or names no app folder leaves the version unknown, which the inventory shows as ambiguous.
function portableAppRoot(
  target: PortableTarget,
  layout: PortableLayout,
  scope: InstallInventoryScope,
): string | undefined {
  const file = layout.setupManifestPath;
  try {
    const stat = statSync(file);
    if (!stat.isFile() || stat.size > MAX_SETUP_MANIFEST_BYTES) return undefined;
    return setupManifestAppRoot(JSON.parse(readFileSync(file, "utf8")), target, layout);
  } catch (error) {
    scope.readFailureLog.record("portable-setup-manifest", error, file);
    return undefined;
  }
}

interface PortableApp {
  readonly root: string;
  readonly manifest: PackageManifest;
}

// The same completeness rules as an npm package root: the portable app is the packed npm package.
// The engine check is left out, because a portable install brings its own Node.js.
function portableFinding(app: PortableApp): InstallFindingReason | undefined {
  const { manifest } = app;
  if (manifest.kind === "absent") return "install-incomplete";
  if (manifest.kind === "damaged") return "package-json-damaged";
  // The app folder of another program is not Keiko, whatever version it names.
  if (manifest.name !== undefined && manifest.name !== PACKAGE_NAME) return "package-name-mismatch";
  return hasBuiltKeikoLayout(app.root) ? undefined : "install-incomplete";
}

export interface PortableRootOptions {
  readonly kind: InstallInventoryKind;
  readonly pathRole?: PathRole | undefined;
}

/** The Keiko install in the portable root `folder`, or undefined when it holds no setup manifest. */
export function portableRootCandidate(
  folder: string,
  scope: InstallInventoryScope,
  options: PortableRootOptions,
): InstallCandidate | undefined {
  const target = targetForHost(scope.platform, scope.arch);
  if (target === undefined) return undefined;
  const layout = layoutFor(target, folder);
  if (!existsSync(layout.setupManifestPath)) return undefined;
  const appRoot = portableAppRoot(target, layout, scope);
  const app: PortableApp | undefined =
    appRoot === undefined
      ? undefined
      : {
          root: appRoot,
          manifest: readPackageManifest(appRoot, scope.platform, scope.readFailureLog),
        };
  return {
    kind: options.kind,
    version: app?.manifest.kind === "readable" ? app.manifest.version : undefined,
    location: layout.installRoot,
    // The app folder, as for a registered portable install, so one install found twice is one entry.
    identity: canonicalIdentity(app?.root ?? layout.installRoot, scope),
    finding: app === undefined ? undefined : portableFinding(app),
    installedAs: "portable-root",
    pathRole: options.pathRole,
  };
}
