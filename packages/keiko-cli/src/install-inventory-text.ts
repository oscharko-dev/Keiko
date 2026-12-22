// The words of the install inventory (#3618): the label and the recommendation every entry carries,
// so the guided update (#3619) and repair (#3620) show the same text `keiko doctor` prints.
//
// Plain sentences only, never a location: the terminal adds the location itself, with the home
// folder shortened to `~`. "current" always says what it means: the newest version found on this
// computer.

import type {
  InstallInventoryKind,
  InstallInventoryReason,
  PathRole,
} from "./install-inventory.js";

export const CURRENT_MEANING = "newest version found on this computer";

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
    "Keiko could not read this install's version. Check it before you rely on it.",
  "layout-unrecognized":
    "This `keiko` was not installed in a way Keiko recognizes, for example by another package manager. Check which program it starts.",
  "portable-attestation-unavailable":
    "Keiko could not check this portable install. Run `keiko repair --dry-run` to check it.",
  "portable-registration-unreadable":
    "Keiko could not read the portable registration safely. Run `keiko repair --dry-run` to check it.",
  "package-name-mismatch":
    "This `keiko` belongs to a different program, not to Keiko. Remove it from PATH if Keiko should start instead.",
  "node-engine-mismatch":
    "This install needs a different Node.js version. Update Node.js or the install.",
  "platform-mismatch":
    "This portable registration is for a different operating system or processor and cannot run here.",
  "package-json-damaged": REINSTALL,
  "install-incomplete": REINSTALL,
  "portable-registration-damaged": REPAIR_DRY_RUN,
  "portable-setup-failed": "The last portable setup failed. Run the portable setup again.",
  "portable-root-unattested": REPAIR_DRY_RUN,
  "launcher-state-damaged": REPAIR_DRY_RUN,
  "launcher-target-missing": "The shortcut is gone. Run `keiko repair` to remove its record.",
  "launcher-target-modified": REPAIR_DRY_RUN,
};

// Stale installs get a concrete command where Keiko knows how the install was made.
const STALE_RECOMMENDATIONS: Partial<Record<InstallInventoryKind, string>> = {
  "running-entry": "Start the newest install instead, or update this one.",
  "project-package": "Update it in this project: `npm install @oscharko-dev/keiko@latest`.",
  "project-build": "Update this checkout and run `npm run build`.",
};

export function installEntryLabel(
  kind: InstallInventoryKind,
  pathRole: PathRole | undefined,
): string {
  const label = KIND_LABELS[kind];
  if (pathRole === "shadowed") return `${label}, hidden by an earlier PATH folder`;
  if (pathRole === "winner" && kind !== "path-shim")
    return `${label}, also the first Keiko on PATH`;
  return pathRole === "winner" ? `${label}, the first one found` : label;
}

/** The next step for an install with this reason, or undefined when there is nothing to do. */
export function installRecommendation(
  kind: InstallInventoryKind,
  reason: InstallInventoryReason,
): string | undefined {
  if (reason === "older-than-newest") {
    return STALE_RECOMMENDATIONS[kind] ?? RECOMMENDATIONS["older-than-newest"];
  }
  return RECOMMENDATIONS[reason];
}
