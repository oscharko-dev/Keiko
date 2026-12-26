// The words of the install inventory (#3618): the label and the recommendation every entry carries,
// so the guided update (#3619) and repair (#3620) show the same text `keiko doctor` prints.
//
// Plain sentences only, never a location: the terminal adds the location itself, with the home
// folder shortened to `~`. "current" always says what it means: the newest version found on this
// computer.

import { isProductVersion } from "@oscharko-dev/keiko-contracts/runtime/version";
import type {
  InstalledAs,
  InstallInventoryKind,
  InstallInventoryReason,
  PathRole,
} from "./install-inventory.js";

export const CURRENT_MEANING = "newest version found on this computer";
/** Which installs the newest version leaves out: those that cannot be used or relied on as they are. */
export const NOT_COUNTED = "Installs marked unsupported, ambiguous or needs repair do not count.";

// C0 and C1 control characters, the line and paragraph separators and the bidirectional marks,
// embeddings, overrides and isolates can rewrite or fake terminal lines.
const UNSAFE_RANGES: readonly (readonly [number, number])[] = [
  [0x00, 0x1f],
  [0x7f, 0x9f],
  [0x06_1c, 0x06_1c],
  [0x20_0e, 0x20_0f],
  [0x20_28, 0x20_2e],
  [0x20_66, 0x20_69],
];

function isUnsafeForTerminal(codePoint: number): boolean {
  return UNSAFE_RANGES.some(([first, last]) => codePoint >= first && codePoint <= last);
}

/** `value` with every character that could steer the terminal replaced by `?`. */
export function printableText(value: string): string {
  return Array.from(value, (character) =>
    isUnsafeForTerminal(character.codePointAt(0) ?? 0) ? "?" : character,
  ).join("");
}

const KIND_LABELS: Readonly<Record<InstallInventoryKind, string>> = {
  "running-entry": "Running Keiko",
  "project-build": "This checkout's build",
  "project-package": "Keiko installed in this project",
  "path-shim": "Keiko on PATH",
  "portable-registration": "Portable Keiko",
  "launcher-record": "Launcher shortcut",
};

const REPAIR_DRY_RUN = "Run `keiko repair --dry-run` to see what needs repair.";
const REINSTALL =
  "Reinstall it: `npm install @oscharko-dev/keiko` in a project, or `npm install -g @oscharko-dev/keiko` for a global install.";

const RECOMMENDATIONS: Readonly<Record<InstallInventoryReason, string | undefined>> = {
  "newest-found": undefined,
  "older-than-newest": "Update it, or remove it if you no longer use it.",
  "version-unreadable":
    "Keiko could not determine the version of this install or read all of its files. Check the install and your access to it before you rely on it.",
  "layout-unrecognized":
    "This `keiko` was not installed in a way Keiko recognizes, for example by another package manager. Check which program it starts.",
  "portable-attestation-unavailable":
    "Keiko could not check this portable install. Check access to its files and run doctor again.",
  "portable-registration-unreadable":
    "Keiko could not read the portable registration safely. Run `keiko repair --dry-run` to check it.",
  "launcher-state-unreadable":
    "Keiko could not read the launcher records. Run `keiko repair --dry-run` to check them.",
  "package-name-mismatch":
    "This `keiko` belongs to a different program, not to Keiko. Remove it from PATH if Keiko should start instead.",
  "node-engine-mismatch": "Use a Node.js version this install supports, or update the install.",
  "platform-mismatch":
    "This portable registration is for a different operating system or processor and cannot run here.",
  "package-json-damaged": REINSTALL,
  "install-incomplete": REINSTALL,
  "portable-registration-damaged": REPAIR_DRY_RUN,
  "portable-setup-failed": "The last portable setup failed. Run the portable setup again.",
  "portable-root-unattested": REPAIR_DRY_RUN,
  "launcher-state-damaged": REPAIR_DRY_RUN,
  "launcher-target-missing":
    "The shortcut is gone. Run `keiko repair` to remove its record. Resolve any problem reported for launcher-state.json first.",
  "launcher-target-modified": REPAIR_DRY_RUN,
};

// Stale installs get a concrete command where Keiko knows how the install was made. A global npm
// install is removed or updated with the npm prefix it lives in: plain `npm -g` acts on the active
// prefix, which is usually the newer install that hides this one.
// Doctor shows a global install's package root; npm's `--prefix` wants the npm folder above it.
const PREFIX_FOLDER =
  "(its location without `node_modules/@oscharko-dev/keiko`, and on macOS and Linux also without `lib`)";
const GLOBAL_UPDATE = `Update it, or remove it if you no longer use it, with npm's \`--prefix\` set to the npm folder of this install ${PREFIX_FOLDER}, for example \`npm uninstall -g --prefix <folder> @oscharko-dev/keiko\`.`;
const STALE_RECOMMENDATIONS: Partial<Record<InstallInventoryKind, string>> = {
  "running-entry": "Start the newest install instead, or update this one.",
  "project-build": "Update this checkout and run `npm run build`.",
  "path-shim": GLOBAL_UPDATE,
};

// A damaged or half-installed npm install is reinstalled where it lives, for the same reason: plain
// `npm -g` would install into the active prefix, and the damaged copy would keep starting.
const GLOBAL_REINSTALL = `Reinstall it with npm's \`--prefix\` set to the npm folder of this install ${PREFIX_FOLDER}, for example \`npm install -g --prefix <folder> @oscharko-dev/keiko\`.`;
const REINSTALL_RECOMMENDATIONS: Partial<Record<InstallInventoryKind, string>> = {
  "project-package": "Reinstall it in this project: `npm install @oscharko-dev/keiko`.",
  "path-shim": GLOBAL_REINSTALL,
};

// A `keiko` on PATH from another project's `node_modules/.bin` belongs to that project.
function projectUpdate(where: string, version: string | undefined): string {
  return isProductVersion(version)
    ? `Update it ${where}: \`npm install @oscharko-dev/keiko@${version}\`. If that version is unavailable from your npm registry, start the newer install instead.`
    : `Update it ${where} to the newer version shown by Keiko.`;
}
const OTHER_PROJECT_REINSTALL =
  "Reinstall it in the project it belongs to: `npm install @oscharko-dev/keiko`.";

// Keiko's package without a sign of how npm installed it is reinstalled the way it was installed.
const UNKNOWN_PACKAGE_RECOMMENDATION = `Keiko cannot tell whether a project or a global npm install put Keiko here. Reinstall it the way it was installed: in its project, or with npm's \`--prefix\` set to its npm folder ${PREFIX_FOLDER} for a global install.`;

function needsReinstall(reason: InstallInventoryReason): boolean {
  return reason === "package-json-damaged" || reason === "install-incomplete";
}

// The npm command for a stale or damaged npm install, bound to where that install lives.
function npmRecommendation(
  kind: InstallInventoryKind,
  reason: InstallInventoryReason,
  installedAs: InstalledAs | undefined,
  referenceVersion: string | undefined,
): string | undefined {
  if (installedAs === "unknown-package") return UNKNOWN_PACKAGE_RECOMMENDATION;
  const projectBin = kind === "path-shim" && installedAs === "project-bin";
  if (reason === "older-than-newest") {
    if (projectBin) return projectUpdate("in the project it belongs to", referenceVersion);
    if (kind === "project-package") return projectUpdate("in this project", referenceVersion);
    return STALE_RECOMMENDATIONS[kind] ?? RECOMMENDATIONS["older-than-newest"];
  }
  if (projectBin) return OTHER_PROJECT_REINSTALL;
  return REINSTALL_RECOMMENDATIONS[kind] ?? RECOMMENDATIONS[reason];
}

// A portable root has no npm folder: it is updated or restored with the portable package.
const PORTABLE_RESTORE =
  "Get a fresh portable package. If the damaged folder occupies the setup destination, move it aside and keep its runtime state. Run setup from the fresh package.";
const PORTABLE_UPDATE = "Update this portable Keiko with the newest portable package";

function portableRecommendation(
  kind: InstallInventoryKind,
  reason: InstallInventoryReason,
): string | undefined {
  if (needsReinstall(reason)) return PORTABLE_RESTORE;
  if (reason !== "older-than-newest") return undefined;
  return kind === "path-shim"
    ? `${PORTABLE_UPDATE}, or take the folder containing its launcher off PATH if you no longer use it.`
    : `${PORTABLE_UPDATE}, or remove it if you no longer use it.`;
}

// Only a `keiko` on PATH can be taken off PATH; any other place simply holds another program.
const OTHER_PROGRAM_IN_FOLDER = "This folder holds a different program, not Keiko.";

export function installEntryLabel(
  kind: InstallInventoryKind,
  pathRole: PathRole | undefined,
  installedAs?: InstalledAs,
  pathWinnerUncertain = false,
): string {
  const label =
    kind === "path-shim" && installedAs === "portable-root"
      ? "Portable Keiko on PATH"
      : KIND_LABELS[kind];
  if (pathRole === "shadowed") return `${label}, hidden by an earlier PATH folder`;
  if (pathRole !== "winner") return label;
  const winner = kind === "path-shim" ? "the first one found" : "also the first Keiko on PATH";
  return `${label}, ${winner}${pathWinnerUncertain ? " in the folders checked" : ""}`;
}

export function profileRegistrationRecommendation(
  reason: InstallInventoryReason,
): string | undefined {
  if (
    reason === "portable-registration-damaged" ||
    reason === "portable-registration-unreadable" ||
    reason === "portable-root-unattested"
  ) {
    return "Run `keiko repair --dry-run` from your home folder to check this registration.";
  }
  return undefined;
}

/** The next step for an install with this reason, or undefined when there is nothing to do. */
export function installRecommendation(
  kind: InstallInventoryKind,
  reason: InstallInventoryReason,
  installedAs?: InstalledAs,
  referenceVersion?: string,
): string | undefined {
  const portable =
    installedAs === "portable-root" ? portableRecommendation(kind, reason) : undefined;
  if (portable !== undefined) return portable;
  if (reason === "older-than-newest" || needsReinstall(reason)) {
    return npmRecommendation(kind, reason, installedAs, referenceVersion);
  }
  if (reason === "package-name-mismatch" && kind !== "path-shim") return OTHER_PROGRAM_IN_FOLDER;
  return RECOMMENDATIONS[reason];
}

// What a folder chosen for the guided update (#3619) or repair (#3620) turned out to be. These
// words replace the inventory's kind labels, which describe where an install was found.
export const INSTALL_FOLDER_LAYOUTS = [
  "checkout",
  "project",
  "global-package",
  "shim-folder",
  "portable",
  "unknown-package",
  "unrecognized",
] as const;
export type InstallFolderLayout = (typeof INSTALL_FOLDER_LAYOUTS)[number];

const FOLDER_LABELS: Readonly<Record<InstallFolderLayout, string>> = {
  checkout: "Keiko checkout",
  project: "Keiko installed in a project",
  "global-package": "Global npm install of Keiko",
  "shim-folder": "Folder with keiko commands",
  portable: "Portable Keiko",
  "unknown-package": "Keiko package, install type unknown",
  unrecognized: "No Keiko install recognized in this folder",
};

export function installFolderLabel(layout: InstallFolderLayout): string {
  return FOLDER_LABELS[layout];
}

const FOLDER_INSTALLED_AS: Partial<Record<InstallFolderLayout, InstalledAs>> = {
  project: "project-bin",
  portable: "portable-root",
};

/** The next step for a chosen folder: the inventory's, unless the layout asks for other words. */
export function installFolderRecommendation(
  layout: InstallFolderLayout,
  kind: InstallInventoryKind,
  reason: InstallInventoryReason,
  referenceVersion?: string,
): string | undefined {
  if (layout === "unrecognized") {
    return reason === "version-unreadable"
      ? "Keiko could not read or check this folder. Check the install and your access to it, then try again."
      : "Choose the folder that holds the Keiko install.";
  }
  // Reinstalling helps a package of unknown install type only when it is unrecognized or damaged.
  if (
    layout === "unknown-package" &&
    (reason === "layout-unrecognized" || needsReinstall(reason))
  ) {
    return UNKNOWN_PACKAGE_RECOMMENDATION;
  }
  if (layout === "global-package") {
    if (reason === "older-than-newest") return GLOBAL_UPDATE;
    if (needsReinstall(reason)) return GLOBAL_REINSTALL;
  }
  return installRecommendation(kind, reason, FOLDER_INSTALLED_AS[layout], referenceVersion);
}
