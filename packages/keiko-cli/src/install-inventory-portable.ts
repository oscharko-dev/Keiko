// Portable install roots of the install inventory (#3618), recognised by their setup manifest.
//
// The folder classifier and a portable root on PATH read a root the same way: the setup manifest,
// with a size bound, names the app folder, and the app's `package.json` gives the version. A
// registered portable install is attested by `keiko repair`'s own check instead (see
// `install-inventory-sources.ts`); this reader is for a folder nobody registered.

import { statSync } from "node:fs";
import { readBoundedRegularFile } from "./small-state-file.js";
import type {
  InstallCandidate,
  InstallFindingReason,
  InstallInventoryKind,
  InstallInventoryScope,
  PathRole,
} from "./install-inventory.js";
import {
  canonicalIdentity,
  missingLayoutFinding,
  pathApiFor,
  probeInventoryPath,
  readPackageManifest,
  type PackageManifest,
} from "./install-inventory-package.js";
import { hasBuiltKeikoLayout } from "./install-layout.js";
import {
  PACKAGE_NAME,
  layoutFor,
  layoutForWindowsGeneration,
  portableLaunchFiles,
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
 * The layout a parsed portable setup manifest names, or undefined when it names none. Schema 1
 * keeps the app in `<root>/app`; a Windows generation install (schema 2) keeps it under
 * `.portable/generations/<sha>`, as portable setup lays it out. A malformed generation
 * binding throws a `SyntaxError`: it is malformed input, like a manifest that is not JSON.
 */
export function setupManifestLayout(
  manifest: unknown,
  target: PortableTarget,
  layout: PortableLayout,
): PortableLayout | undefined {
  if (!isRecord(manifest)) return undefined;
  if (manifest.schemaVersion === 1) return layout;
  if (manifest.schemaVersion !== 2 || target !== "windows-x64") return undefined;
  let generation: WindowsGenerationBinding;
  try {
    generation = parseWindowsGenerationBinding(manifest.windowsGeneration);
  } catch (error) {
    throw new SyntaxError("portable setup manifest Windows generation binding is malformed", {
      cause: error,
    });
  }
  return layoutForWindowsGeneration(layout, generation);
}

// The layout from the setup manifest. A manifest that is too large, not a file, cannot be read
// or names no app folder leaves the version unknown, which the inventory shows as ambiguous.
function portableLayoutFromManifest(
  target: PortableTarget,
  layout: PortableLayout,
  scope: InstallInventoryScope,
): PortableLayout | undefined {
  const file = layout.setupManifestPath;
  try {
    const stat = statSync(file);
    if (!stat.isFile() || stat.size > MAX_SETUP_MANIFEST_BYTES) return undefined;
    const text = readBoundedRegularFile(file, MAX_SETUP_MANIFEST_BYTES);
    return text === undefined ? undefined : setupManifestLayout(JSON.parse(text), target, layout);
  } catch (error) {
    scope.readFailureLog.record("portable-setup-manifest", error, file);
    return undefined;
  }
}

interface PortableApp {
  readonly layout: PortableLayout;
  readonly manifest: PackageManifest;
}

// The same completeness rules as an npm package root: the portable app is the packed npm package.
// The engine check is left out, because a portable install brings its own Node.js.
function portableFinding(
  app: PortableApp,
  scope: InstallInventoryScope,
): InstallFindingReason | undefined {
  const { manifest } = app;
  if (manifest.kind === "absent") return "install-incomplete";
  if (manifest.kind === "damaged") return "package-json-damaged";
  if (manifest.kind === "unreadable") return "version-unreadable";
  // The app folder of another program is not Keiko, whatever version it names.
  if (manifest.name !== undefined && manifest.name !== PACKAGE_NAME) return "package-name-mismatch";
  if (!hasBuiltKeikoLayout(app.layout.appRoot))
    return missingLayoutFinding(app.layout.appRoot, scope);
  return portableLaunchFinding(app.layout, scope);
}

function portableLaunchFinding(
  layout: PortableLayout,
  scope: InstallInventoryScope,
): InstallFindingReason | undefined {
  for (const { path } of portableLaunchFiles(layout)) {
    try {
      if (statSync(path, { throwIfNoEntry: false })?.isFile() !== true) {
        return "install-incomplete";
      }
    } catch (error) {
      scope.readFailureLog.record("folder-stat", error, path);
      return "portable-attestation-unavailable";
    }
  }
  return undefined;
}

export interface PortableRootOptions {
  readonly kind: InstallInventoryKind;
  readonly pathRole?: PathRole | undefined;
}

function portableInventoryRoot(folder: string, platform: NodeJS.Platform): string {
  if (platform !== "darwin") return folder;
  const api = pathApiFor(platform);
  if (api.basename(folder).toLowerCase().endsWith(".app")) {
    return api.join(folder, "Contents", "Resources");
  }
  const parent = api.dirname(folder);
  if (
    api.basename(folder).toLowerCase() === "macos" &&
    api.basename(parent).toLowerCase() === "contents" &&
    api.basename(api.dirname(parent)).toLowerCase().endsWith(".app")
  ) {
    return api.join(api.dirname(parent), "Contents", "Resources");
  }
  return folder;
}

/** The Keiko install in the portable root `folder`, or undefined when it holds no setup manifest. */
export function portableRootCandidate(
  folder: string,
  scope: InstallInventoryScope,
  options: PortableRootOptions,
): InstallCandidate | undefined {
  const target =
    scope.platform === "win32" ? "windows-x64" : targetForHost(scope.platform, scope.arch);
  if (target === undefined) return undefined;
  const layout = layoutFor(target, portableInventoryRoot(folder, scope.platform));
  const probe = probeInventoryPath(layout.setupManifestPath, scope.readFailureLog);
  if (probe.kind === "unreadable" && options.kind === "path-shim") {
    return {
      kind: "path-shim",
      version: undefined,
      finding: "version-unreadable",
      location: folder,
      identity: canonicalIdentity(folder, scope),
      pathRole: options.pathRole,
    };
  }
  if (probe.kind !== "present") return undefined;
  return candidateForPortableLayout(
    layout,
    portableLayoutFromManifest(target, layout, scope),
    scope,
    options,
  );
}

function candidateForPortableLayout(
  layout: PortableLayout,
  appLayout: PortableLayout | undefined,
  scope: InstallInventoryScope,
  options: PortableRootOptions,
): InstallCandidate {
  const app: PortableApp | undefined =
    appLayout === undefined
      ? undefined
      : {
          layout: appLayout,
          manifest: readPackageManifest(appLayout.appRoot, scope.platform, scope.readFailureLog),
        };
  return {
    kind: options.kind,
    version: app?.manifest.kind === "readable" ? app.manifest.version : undefined,
    location: layout.installRoot,
    // The app folder, as for a registered portable install, so one install found twice is one entry.
    identity: canonicalIdentity(app?.layout.appRoot ?? layout.installRoot, scope),
    finding: app === undefined ? undefined : portableFinding(app, scope),
    installedAs: "portable-root",
    pathRole: options.pathRole,
  };
}
