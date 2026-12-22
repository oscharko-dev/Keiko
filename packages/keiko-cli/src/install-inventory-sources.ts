// The bounded producers of the install inventory (#3618), apart from PATH
// (install-inventory-path.ts).
//
// Each producer reads one named place and nothing around it: the running entry from argv, the
// current project through the install-layout helpers, and the portable registration and launcher
// records in the runtime state folder through their own readers. The state folder is resolved
// exactly as `keiko start` resolves it and is never created; when it does not exist, both state
// sources are reported as skipped.

import { existsSync, readFileSync } from "node:fs";
import type {
  InstallCandidate,
  InstallInventoryScope,
  InstallInventorySkipSource,
  InstallSourceResult,
} from "./install-inventory.js";
import type { InstallReadFailureLog } from "./install-inventory-failures.js";
import {
  canonicalIdentity,
  packageCandidate,
  packageRootOfCliEntry,
  pathApiFor,
  readPackageManifest,
  realPathOrSelf,
} from "./install-inventory-package.js";
import { hasBuiltKeikoLayout, localPackageRoot } from "./install-layout.js";
import { hashContent, loadState, type LauncherStateEntry } from "./launcher-state.js";
import { attestedPortableInstallRecord } from "./portable-install.js";
import {
  isPortableInstallRegistrationCorrupt,
  readPortableInstallRegistration,
  type PortableInstallRegistration,
} from "./portable-registration.js";
import { PACKAGE_NAME, REGISTRATION_FILE, targetForHost } from "./portable-shared.js";
import { resolveStateDir } from "./state-paths.js";

const EMPTY: InstallSourceResult = { candidates: [], skipped: [] };

function only(candidate: InstallCandidate): InstallSourceResult {
  return { candidates: [candidate], skipped: [] };
}

function skippedSource(
  source: InstallInventorySkipSource,
  reason: "running-entry-unavailable" | "state-dir-absent",
  location: string | undefined,
): InstallSourceResult {
  return { candidates: [], skipped: [{ source, reason, location }] };
}

export function collectRunningCandidate(context: InstallInventoryScope): InstallSourceResult {
  const entry = context.argv[1];
  const api = pathApiFor(context.platform);
  if (typeof entry !== "string" || entry.length === 0 || !api.isAbsolute(entry)) {
    return skippedSource("running-entry", "running-entry-unavailable", undefined);
  }
  // `node_modules/.bin/keiko` links to the package's own entry: resolve the link first, so the
  // running entry and the install it belongs to are recognised as one.
  const root = packageRootOfCliEntry(
    realPathOrSelf(entry, context.readFailureLog),
    context.platform,
  );
  const location = root ?? entry;
  return only({
    kind: "running-entry",
    version: context.runningVersion,
    location,
    identity: canonicalIdentity(location, context),
    finding: undefined,
  });
}

function projectBuildCandidate(context: InstallInventoryScope): InstallCandidate | undefined {
  const manifest = readPackageManifest(context.cwd, context.platform, context.readFailureLog);
  if (manifest.kind !== "readable" || manifest.name !== PACKAGE_NAME) return undefined;
  if (!hasBuiltKeikoLayout(context.cwd)) return undefined;
  return packageCandidate({ kind: "project-build", root: context.cwd, context });
}

function projectPackageCandidate(context: InstallInventoryScope): InstallCandidate | undefined {
  const root = localPackageRoot(context.cwd);
  if (!existsSync(root)) return undefined;
  return packageCandidate({ kind: "project-package", root, context });
}

export function collectProjectCandidates(context: InstallInventoryScope): InstallSourceResult {
  const candidates = [projectBuildCandidate(context), projectPackageCandidate(context)].filter(
    (candidate): candidate is InstallCandidate => candidate !== undefined,
  );
  return { candidates, skipped: [] };
}

function existingStateDir(context: InstallInventoryScope): string | undefined {
  const stateDir = resolveStateDir(context.cwd, context.env);
  return existsSync(stateDir) ? stateDir : undefined;
}

function stateDirLocation(context: InstallInventoryScope): string {
  return resolveStateDir(context.cwd, context.env);
}

function portableCandidate(
  registration: PortableInstallRegistration | undefined,
  partial: Pick<InstallCandidate, "finding" | "location" | "identity">,
): InstallCandidate {
  return {
    kind: "portable-registration",
    version: registration?.packageVersion,
    ...partial,
  };
}

function attestedPortable(
  stateDir: string,
  registration: PortableInstallRegistration,
  context: InstallInventoryScope,
): InstallCandidate {
  let record: ReturnType<typeof attestedPortableInstallRecord>;
  try {
    record = attestedPortableInstallRecord(stateDir, context.env, context.home);
  } catch (error) {
    // The attestation could not run (for example the Windows shortcut reader was unavailable):
    // the evidence is not clear, so the install is ambiguous, not damaged.
    context.readFailureLog.record("portable-attestation", error);
    return portableCandidate(registration, {
      finding: "portable-attestation-unavailable",
      location: undefined,
      identity: undefined,
    });
  }
  const managedRoot = record?.layout === undefined ? undefined : record.managedRoot;
  if (managedRoot === undefined) {
    return portableCandidate(registration, {
      finding: "portable-root-unattested",
      location: undefined,
      identity: undefined,
    });
  }
  return portableCandidate(registration, {
    finding: undefined,
    location: managedRoot,
    identity: canonicalIdentity(managedRoot, context),
  });
}

function registrationFinding(
  registration: PortableInstallRegistration,
  context: InstallInventoryScope,
): InstallCandidate["finding"] {
  if (registration.status === "setup-failed") return "portable-setup-failed";
  const host = targetForHost(context.platform, context.arch);
  return registration.platformTarget === host ? undefined : "platform-mismatch";
}

type RegistrationRead =
  | { readonly kind: "readable"; readonly registration: PortableInstallRegistration | undefined }
  | { readonly kind: "portable-registration-damaged" | "portable-registration-unreadable" };

function readRegistration(
  stateDir: string,
  readFailureLog: InstallReadFailureLog,
): RegistrationRead {
  try {
    if (isPortableInstallRegistrationCorrupt(stateDir)) {
      return { kind: "portable-registration-damaged" };
    }
    return { kind: "readable", registration: readPortableInstallRegistration(stateDir) };
  } catch (error) {
    // The reader refuses an unsafe state folder or registration file (a link, a non-file).
    readFailureLog.record("portable-registration", error);
    return { kind: "portable-registration-unreadable" };
  }
}

export function collectPortableCandidates(context: InstallInventoryScope): InstallSourceResult {
  const stateDir = existingStateDir(context);
  if (stateDir === undefined) {
    return skippedSource("portable-registration", "state-dir-absent", stateDirLocation(context));
  }
  const registrationFile = pathApiFor(context.platform).join(stateDir, REGISTRATION_FILE);
  const read = readRegistration(stateDir, context.readFailureLog);
  if (read.kind !== "readable") {
    return only(
      portableCandidate(undefined, {
        finding: read.kind,
        location: registrationFile,
        identity: undefined,
      }),
    );
  }
  const registration = read.registration;
  if (registration === undefined) return EMPTY;
  const finding = registrationFinding(registration, context);
  if (finding !== undefined) {
    return only(
      portableCandidate(registration, { finding, location: registrationFile, identity: undefined }),
    );
  }
  return only(attestedPortable(stateDir, registration, context));
}

type LauncherHealth = "missing" | "modified" | "intact";

// The same test `keiko repair` applies before it prunes a record: the shortcut still exists and
// still has the content Keiko wrote.
function launcherHealth(
  entry: LauncherStateEntry,
  readFailureLog: InstallReadFailureLog,
): LauncherHealth {
  if (!existsSync(entry.path)) return "missing";
  try {
    return hashContent(readFileSync(entry.path, "utf8")) === entry.contentSha256
      ? "intact"
      : "modified";
  } catch (error) {
    // A shortcut that exists but cannot be read no longer proves what Keiko wrote.
    readFailureLog.record("launcher-shortcut", error);
    return "modified";
  }
}

function launcherCandidate(
  entry: LauncherStateEntry,
  readFailureLog: InstallReadFailureLog,
): InstallCandidate | undefined {
  const health = launcherHealth(entry, readFailureLog);
  if (health === "intact") return undefined;
  return {
    kind: "launcher-record",
    version: undefined,
    location: entry.path,
    identity: undefined,
    finding: health === "missing" ? "launcher-target-missing" : "launcher-target-modified",
  };
}

// An intact launcher record starts one of the installs listed elsewhere, so only records that
// need attention become entries.
export function collectLauncherCandidates(context: InstallInventoryScope): InstallSourceResult {
  const stateDir = existingStateDir(context);
  if (stateDir === undefined) {
    return skippedSource("launcher-records", "state-dir-absent", stateDirLocation(context));
  }
  let warnings = 0;
  let entries: readonly LauncherStateEntry[] = [];
  try {
    entries = loadState(stateDir, {
      homedir: context.home,
      onWarn: (): void => {
        // The reader's own message names paths; the inventory keeps only that it happened.
        warnings += 1;
      },
    }).entries;
  } catch (error) {
    // `loadState` is best-effort by contract; should it still throw, the records are unreadable.
    context.readFailureLog.record("launcher-state", error);
    warnings += 1;
  }
  const candidates = entries
    .map((entry) => launcherCandidate(entry, context.readFailureLog))
    .filter((candidate): candidate is InstallCandidate => candidate !== undefined);
  if (warnings > 0) {
    candidates.unshift({
      kind: "launcher-record",
      version: undefined,
      location: stateDir,
      identity: undefined,
      finding: "launcher-state-damaged",
    });
  }
  return { candidates, skipped: [] };
}
