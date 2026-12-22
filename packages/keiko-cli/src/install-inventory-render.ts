// The people-first text of the install inventory (#3618), printed by `keiko doctor`.
//
// Locations are shown with the home folder shortened to `~`; they appear only on the person's own
// terminal, never in a log. Every entry names its stable reason code, so a support conversation can
// refer to it, and "current" always says what it means: the newest version found on this computer.

import type {
  InstallInventory,
  InstallInventoryEntry,
  InstallInventoryReason,
  InstallInventorySkip,
} from "./install-inventory.js";
import { foldsCase, pathApiFor } from "./install-inventory-package.js";

export const CURRENT_MEANING = "newest version found on this computer";

const KIND_LABELS: Readonly<Record<InstallInventoryEntry["kind"], string>> = {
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
const STALE_RECOMMENDATIONS: Partial<Record<InstallInventoryEntry["kind"], string>> = {
  "running-entry": "Start the newest install instead, or update this one.",
  "project-package": "Update it in this project: `npm install @oscharko-dev/keiko@latest`.",
  "project-build": "Update this checkout and run `npm run build`.",
};

const SKIP_TEXT: Readonly<Record<InstallInventorySkip["reason"], string>> = {
  "running-entry-unavailable": "the running entry is not known",
  "state-dir-absent": "there is no runtime state folder yet",
  "path-unset": "PATH is empty",
  "path-entry-missing": "the folder does not exist",
  "path-entry-relative": "the entry is not an absolute folder",
  "path-entry-unexpanded": "the entry holds a variable that was never expanded",
  "path-entries-truncated": "PATH has more entries than Keiko reads",
};

const SKIP_SOURCE_TEXT: Readonly<Record<InstallInventorySkip["source"], string>> = {
  "running-entry": "Running entry",
  path: "PATH",
  "portable-registration": "Portable registration",
  "launcher-records": "Launcher records",
};

function sameStart(path: string, prefix: string, platform: NodeJS.Platform): boolean {
  return foldsCase(platform)
    ? path.toLowerCase().startsWith(prefix.toLowerCase())
    : path.startsWith(prefix);
}

/** `location` with the home folder shortened to `~`, using the platform's own separators. */
export function displayLocation(location: string, home: string, platform: NodeJS.Platform): string {
  const api = pathApiFor(platform);
  const trimmedHome = home.endsWith(api.sep) ? home.slice(0, -1) : home;
  if (trimmedHome.length === 0) return location;
  if (location.length === trimmedHome.length && sameStart(location, trimmedHome, platform)) {
    return "~";
  }
  if (sameStart(location, `${trimmedHome}${api.sep}`, platform)) {
    return `~${location.slice(trimmedHome.length)}`;
  }
  return location;
}

export function entryLabel(entry: InstallInventoryEntry): string {
  const label = KIND_LABELS[entry.kind];
  if (entry.pathRole === "shadowed") return `${label}, hidden by an earlier PATH folder`;
  if (entry.pathRole === "winner" && entry.kind !== "path-shim") {
    return `${label}, also the first Keiko on PATH`;
  }
  return entry.pathRole === "winner" ? `${label}, the first one found` : label;
}

export function statusText(
  entry: InstallInventoryEntry,
  newestVersion: string | undefined,
): string {
  switch (entry.status) {
    case "current":
      return `current, the ${CURRENT_MEANING}`;
    case "stale":
      return `stale, older than ${newestVersion ?? "another install"}, the ${CURRENT_MEANING}`;
    case "unsupported":
      return "unsupported";
    case "ambiguous":
      return "ambiguous, Keiko cannot tell whether it is current";
    case "repair-required":
      return "needs repair";
  }
}

export function recommendationFor(entry: InstallInventoryEntry): string | undefined {
  if (entry.reason === "older-than-newest") {
    return STALE_RECOMMENDATIONS[entry.kind] ?? RECOMMENDATIONS["older-than-newest"];
  }
  return RECOMMENDATIONS[entry.reason];
}

interface RenderContext {
  readonly home: string;
  readonly platform: NodeJS.Platform;
}

function entryLines(
  entry: InstallInventoryEntry,
  inventory: InstallInventory,
  context: RenderContext,
): readonly string[] {
  const lines = [
    `  ${entryLabel(entry)}`,
    `    status: ${statusText(entry, inventory.newestVersion)}`,
  ];
  lines.push(`    version: ${entry.version ?? "(not readable)"}`);
  if (entry.location !== undefined) {
    lines.push(`    location: ${displayLocation(entry.location, context.home, context.platform)}`);
  }
  lines.push(`    reason code: ${entry.reason}`);
  const recommendation = recommendationFor(entry);
  if (recommendation !== undefined) lines.push(`    next step: ${recommendation}`);
  return lines;
}

interface SkipGroup {
  readonly sources: InstallInventorySkip["source"][];
  readonly skip: InstallInventorySkip;
}

// Sources skipped for the same reason at the same place (both state sources without a state
// folder) share one line.
function groupSkips(skipped: readonly InstallInventorySkip[]): readonly SkipGroup[] {
  const groups: SkipGroup[] = [];
  for (const skip of skipped) {
    const previous = groups.at(-1);
    if (
      previous?.skip.reason === skip.reason &&
      previous.skip.location === skip.location &&
      !previous.sources.includes(skip.source)
    ) {
      previous.sources.push(skip.source);
    } else {
      groups.push({ sources: [skip.source], skip });
    }
  }
  return groups;
}

function skipLine(group: SkipGroup, context: RenderContext): string {
  const { skip } = group;
  const where =
    skip.location === undefined
      ? ""
      : ` (${displayLocation(skip.location, context.home, context.platform)})`;
  const sources = group.sources.map((source, index) =>
    index === 0 ? SKIP_SOURCE_TEXT[source] : SKIP_SOURCE_TEXT[source].toLowerCase(),
  );
  return `  ${sources.join(" and ")}${where}: ${SKIP_TEXT[skip.reason]}`;
}

// Places that could not be read, by step and closed kind; never a path or an error message.
function readFailureLines(inventory: InstallInventory): string[] {
  const { readFailures } = inventory;
  if (readFailures.length === 0) return [];
  const causes = [
    ...new Set(readFailures.map((failure) => `${failure.step}: ${failure.errorKind}`)),
  ];
  const places = readFailures.length === 1 ? "1 place" : `${readFailures.length} places`;
  return [
    "",
    `Could not read ${places} (${causes.join(", ")}). The list above shows what that means for each install.`,
  ];
}

export function renderInstallInventory(
  inventory: InstallInventory,
  context: RenderContext,
): string {
  const lines = [
    "Installs on this computer:",
    `  "current" means the ${CURRENT_MEANING}. Keiko does not check for newer releases here.`,
    "",
  ];
  if (inventory.entries.length === 0) lines.push("  No Keiko install found in the places checked.");
  for (const entry of inventory.entries) lines.push(...entryLines(entry, inventory, context));
  if (inventory.skipped.length > 0) {
    lines.push("", "Not checked:");
    for (const group of groupSkips(inventory.skipped)) lines.push(skipLine(group, context));
  }
  lines.push(...readFailureLines(inventory));
  return `${lines.join("\n")}\n`;
}
