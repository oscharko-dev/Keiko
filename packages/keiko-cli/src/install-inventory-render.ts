// The people-first text of the install inventory (#3618), printed by `keiko doctor`.
//
// Locations are shown with the home folder shortened to `~`; they appear only on the person's own
// terminal, never in a log. Every entry names its stable reason code, so a support conversation can
// refer to it, and "current" always says what it means: the newest version found on this computer.
// Every value that comes from the computer (a version, a location) passes `printableText`, so a
// hostile manifest or PATH entry cannot rewrite or fake a line of the report.

import {
  referenceVersionFor,
  type InstallInventory,
  type NewestVersions,
  type InstallInventoryEntry,
  type InstallInventorySkip,
} from "./install-inventory.js";
import { foldsCase, pathApiFor } from "./install-inventory-package.js";
import { CURRENT_MEANING, NOT_COUNTED, printableText } from "./install-inventory-text.js";

const SKIP_TEXT: Readonly<Record<InstallInventorySkip["reason"], string>> = {
  "running-entry-unavailable": "the running entry is not known",
  "state-dir-absent": "there is no runtime state folder yet",
  "path-unset": "PATH is empty",
  "path-entry-missing": "the folder does not exist or Keiko cannot open it",
  "path-entry-relative": "the entry is not an absolute folder",
  "path-entry-unexpanded": "the entry holds a variable that was never expanded",
  "path-entries-truncated": "PATH has more entries than Keiko reads",
  "launcher-records-truncated": "launcher records beyond the scan limit",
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

/** `location` with the home folder shortened to `~` and every unsafe character replaced. */
export function displayLocation(location: string, home: string, platform: NodeJS.Platform): string {
  return printableText(shortenedLocation(location, home, platform));
}

function shortenedLocation(location: string, home: string, platform: NodeJS.Platform): string {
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

type NewestFound = Pick<InstallInventory, "newestVersion" | "newestReleaseVersion">;

function newest(found: NewestFound): NewestVersions {
  return { newest: found.newestVersion, newestRelease: found.newestReleaseVersion };
}

function comparedWithRelease(entry: InstallInventoryEntry, found: NewestFound): boolean {
  return (
    entry.version !== undefined &&
    referenceVersionFor(entry.version, newest(found)) !== found.newestVersion
  );
}

function currentText(entry: InstallInventoryEntry, found: NewestFound): string {
  return comparedWithRelease(entry, found)
    ? "current, the newest release found on this computer (a newer prerelease is installed too)"
    : `current, the ${CURRENT_MEANING}`;
}

function staleText(entry: InstallInventoryEntry, found: NewestFound): string {
  if (entry.version === undefined)
    return `stale, older than another install, the ${CURRENT_MEANING}`;
  const reference = printableText(
    referenceVersionFor(entry.version, newest(found)) ?? "another install",
  );
  return comparedWithRelease(entry, found)
    ? `stale, older than ${reference}, the newest release found on this computer`
    : `stale, older than ${reference}, the ${CURRENT_MEANING}`;
}

// A record Keiko cannot read (a shortcut list, a portable registration) has no version to judge.
const UNREADABLE_RECORD_REASONS: ReadonlySet<InstallInventoryEntry["reason"]> = new Set([
  "launcher-state-unreadable",
  "portable-registration-unreadable",
]);

const RECORD_KINDS: ReadonlySet<InstallInventoryEntry["kind"]> = new Set([
  "launcher-record",
  "portable-registration",
]);

function ambiguousText(entry: InstallInventoryEntry): string {
  return UNREADABLE_RECORD_REASONS.has(entry.reason)
    ? "ambiguous, Keiko cannot read this record"
    : "ambiguous, Keiko cannot tell whether it is current";
}

export function statusText(entry: InstallInventoryEntry, found: NewestFound): string {
  switch (entry.status) {
    case "current":
      return currentText(entry, found);
    case "stale":
      return staleText(entry, found);
    case "unsupported":
      return "unsupported";
    case "ambiguous":
      return ambiguousText(entry);
    case "repair-required":
      return "needs repair";
  }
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
  const lines = [`  ${entry.label}`, `    status: ${statusText(entry, inventory)}`];
  if (entry.version !== undefined) {
    lines.push(`    version: ${printableText(entry.version)}`);
  } else if (!RECORD_KINDS.has(entry.kind)) {
    // A record kind shows a version only when it names one; another install says it is missing.
    lines.push("    version: (not readable)");
  }
  if (entry.installedVersion !== undefined) {
    lines.push(`    installed version: ${printableText(entry.installedVersion)}`);
  }
  if (entry.location !== undefined) {
    lines.push(`    location: ${displayLocation(entry.location, context.home, context.platform)}`);
  }
  lines.push(`    reason code: ${entry.reason}`);
  if (entry.recommendation !== undefined) lines.push(`    next step: ${entry.recommendation}`);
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
  const count = skip.count === undefined ? "" : ` (${String(skip.count)})`;
  return `  ${sources.join(" and ")}${where}: ${SKIP_TEXT[skip.reason]}${count}`;
}

// Reads that failed, by step and closed kind; never a path or an error message.
function readFailureLines(inventory: InstallInventory): string[] {
  const { readFailures } = inventory;
  if (readFailures.length === 0) return [];
  const causes = [
    ...new Set(readFailures.map((failure) => `${failure.step}: ${failure.errorKind}`)),
  ];
  // One folder can fail several reads, so the number is of reads, not of places.
  const reads = readFailures.length === 1 ? "1 read" : `${String(readFailures.length)} reads`;
  return [
    "",
    `${reads} failed (${causes.join(", ")}). An install may be missing from the list or shown with less detail.`,
  ];
}

export function renderInstallInventory(
  inventory: InstallInventory,
  context: RenderContext,
): string {
  const lines = [
    "Installs on this computer:",
    `  "current" means the ${CURRENT_MEANING}; a release is compared with releases only.`,
    `  ${NOT_COUNTED} Keiko does not check for newer releases here.`,
    "",
  ];
  if (
    context.platform === "win32" &&
    inventory.entries.some(
      (entry) => entry.sources.includes("project-package") || entry.sources.includes("path-shim"),
    )
  ) {
    lines.push(
      "  Doctor checks npm installs against the Node.js running doctor.",
      "  A Windows npm command can use its own adjacent node.exe.",
      "",
    );
  }
  if (inventory.entries.length === 0) lines.push("  No Keiko install found in the places checked.");
  for (const entry of inventory.entries) lines.push(...entryLines(entry, inventory, context));
  if (inventory.skipped.length > 0) {
    lines.push("", "Not checked:");
    for (const group of groupSkips(inventory.skipped)) lines.push(skipLine(group, context));
  }
  lines.push(...readFailureLines(inventory));
  return `${lines.join("\n")}\n`;
}
