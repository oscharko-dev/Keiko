// The bounded producers of the install inventory (#3618), apart from PATH
// (install-inventory-path.ts).
//
// Each producer reads one named place and nothing around it: the running entry from argv, the
// current project through the install-layout helpers, and the portable registration and launcher
// records in the runtime state folder through their own readers. The state resolver treats an
// empty `KEIKO_STATE_DIR` as unset, and the inventory never creates the folder. Portable setup's
// profile registration is also checked when no alternate state folder was named.
//
// A managed portable install is confirmed with `attestPortableInstallRegistration`, the check
// `keiko repair` runs. It tries the registered root, the default portable root and the roots the
// Start menu entries name until one matches, and verifies the payload of those it tries: on Windows
// it hashes the installed files, which takes longer than the rest.

import { isProductVersion } from "@oscharko-dev/keiko-contracts/runtime/version";
import type {
  InstallCandidate,
  InstallInventoryScope,
  InstallInventorySkipSource,
  InstallSourceResult,
} from "./install-inventory.js";
import type { InstallReadFailureLog } from "./install-inventory-failures.js";
import {
  canonicalIdentity,
  checkoutCandidate,
  foldsCase,
  packageCandidate,
  packageRootOfCliEntry,
  pathApiFor,
  probeInventoryPath,
  realPathOrSelf,
} from "./install-inventory-package.js";
import { packageInstallType } from "./install-inventory-path.js";
import { localPackageRoot } from "./install-layout.js";
import {
  classifyLauncherEntry,
  inspectLauncherState,
  stateFilePath,
  type LauncherStateEntry,
} from "./launcher-state.js";
import { attestPortableInstallRegistration } from "./portable-install.js";
import {
  holdsPortableRegistration,
  readPortableRegistrationSnapshot,
  type PortableInstallRegistration,
} from "./portable-registration.js";
import { REGISTRATION_FILE, targetForHost, targetRuntime } from "./portable-shared.js";
import { DEFAULT_STATE_DIR_NAME, resolveStateDir } from "./state-paths.js";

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

function projectPackageCandidate(context: InstallInventoryScope): InstallCandidate | undefined {
  const root = localPackageRoot(context.cwd);
  if (probeInventoryPath(root, context.readFailureLog).kind !== "present") return undefined;
  // Only a project's own package is a project install: a global npm folder as the working folder,
  // or one without the project's package.json, is reported by the PATH scan while on PATH.
  if (packageInstallType(root, context.platform, context.readFailureLog) !== "project") {
    return undefined;
  }
  return packageCandidate({ kind: "project-package", root, context });
}

export function collectProjectCandidates(context: InstallInventoryScope): InstallSourceResult {
  const candidates = [
    checkoutCandidate(context.cwd, context),
    projectPackageCandidate(context),
  ].filter((candidate): candidate is InstallCandidate => candidate !== undefined);
  return { candidates, skipped: [] };
}

function stateDirLocation(context: InstallInventoryScope): string {
  return resolveStateDir(context.cwd, context.env);
}

function existingStateDir(context: InstallInventoryScope): string | undefined {
  const stateDir = stateDirLocation(context);
  return probeInventoryPath(stateDir, context.readFailureLog).kind !== "absent"
    ? stateDir
    : undefined;
}

function portableCandidate(
  registration: PortableInstallRegistration | undefined,
  partial: Pick<InstallCandidate, "finding" | "location" | "identity">,
): InstallCandidate {
  return {
    kind: "portable-registration",
    // The registration file is hostile input like any manifest: only a product version is shown.
    version: isProductVersion(registration?.packageVersion)
      ? registration.packageVersion
      : undefined,
    ...partial,
    installedAs: "portable-root",
  };
}

function attestedPortable(
  stateDir: string,
  registration: PortableInstallRegistration,
  context: InstallInventoryScope,
): InstallCandidate {
  let record: ReturnType<typeof attestPortableInstallRegistration> | undefined;
  const attestation = { unavailable: false };
  const onAttestationError = (error: unknown): void => {
    attestation.unavailable = true;
    context.readFailureLog.record("portable-attestation", error, stateDir);
  };
  try {
    record = attestPortableInstallRegistration(registration, stateDir, context.env, context.home, {
      onAttestationError,
    });
  } catch (error) {
    attestation.unavailable = true;
    context.readFailureLog.record("portable-attestation", error, stateDir);
  }
  const layout = record?.layout;
  const managedRoot = layout === undefined ? undefined : record?.managedRoot;
  if (layout === undefined || managedRoot === undefined) {
    return portableCandidate(registration, {
      finding: attestation.unavailable
        ? "portable-attestation-unavailable"
        : "portable-root-unattested",
      location: undefined,
      identity: undefined,
    });
  }
  return portableCandidate(registration, {
    finding: undefined,
    location: managedRoot,
    // The portable launcher runs `<appRoot>/dist/cli/index.js`, so a running portable Keiko is
    // recognised by its app folder, not by the root shown to the person.
    identity: canonicalIdentity(layout.appRoot, context),
  });
}

function registrationFinding(
  registration: PortableInstallRegistration,
  context: InstallInventoryScope,
): InstallCandidate["finding"] {
  if (registration.status === "setup-failed") return "portable-setup-failed";
  const target = registration.platformTarget;
  if (targetRuntime(target).nodePlatform !== context.platform) return "platform-mismatch";
  // The host can run a portable Node built for a different processor through emulation.
  return context.platform === "linux" && target !== targetForHost(context.platform, context.arch)
    ? "platform-mismatch"
    : undefined;
}

type RegistrationRead =
  | { readonly kind: "readable"; readonly registration: PortableInstallRegistration | undefined }
  | { readonly kind: "absent" }
  | { readonly kind: "portable-registration-damaged" | "portable-registration-unreadable" };

function readRegistration(
  stateDir: string,
  readFailureLog: InstallReadFailureLog,
): RegistrationRead {
  try {
    if (!holdsPortableRegistration(stateDir)) return { kind: "absent" };
    const snapshot = readPortableRegistrationSnapshot(stateDir);
    if (snapshot.kind === "damaged") return { kind: "portable-registration-damaged" };
    return {
      kind: "readable",
      registration: snapshot.kind === "readable" ? snapshot.registration : undefined,
    };
  } catch (error) {
    // The reader refuses an unsafe state folder or registration file (a link, a non-file).
    readFailureLog.record("portable-registration", error, stateDir);
    return { kind: "portable-registration-unreadable" };
  }
}

function readPortableCandidates(
  stateDir: string,
  context: InstallInventoryScope,
): InstallSourceResult {
  if (probeInventoryPath(stateDir, context.readFailureLog).kind === "absent") {
    return skippedSource("portable-registration", "state-dir-absent", stateDir);
  }
  const registrationFile = pathApiFor(context.platform).join(stateDir, REGISTRATION_FILE);
  // Without a registration there is nothing to refuse, also behind a linked folder.
  const read = readRegistration(stateDir, context.readFailureLog);
  if (read.kind === "absent") return EMPTY;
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

// Portable setup defaults to the profile's own state folder, which the state-folder policy
// already admits. An explicit state directory limits the scan to that selected directory.
export function collectPortableCandidates(context: InstallInventoryScope): InstallSourceResult {
  const runtime = stateDirLocation(context);
  const primary = readPortableCandidates(runtime, context);
  const api = pathApiFor(context.platform);
  if (context.env.KEIKO_STATE_DIR || !api.isAbsolute(context.home)) return primary;
  const profile = api.join(context.home, DEFAULT_STATE_DIR_NAME);
  const key = (path: string): string => (foldsCase(context.platform) ? path.toLowerCase() : path);
  if (key(runtime) === key(profile)) return primary;
  const secondary = readPortableCandidates(profile, context);
  return {
    candidates: [
      ...primary.candidates,
      ...secondary.candidates.map((candidate) => ({
        ...candidate,
        repairUsesProfileState: true as const,
      })),
    ],
    skipped: primary.skipped,
  };
}

type LauncherHealth = "missing" | "modified" | "intact";

// The same test `keiko repair` applies before it prunes a record: the shortcut still exists and
// still has the content Keiko wrote.
function launcherHealth(
  entry: LauncherStateEntry,
  readFailureLog: InstallReadFailureLog,
): LauncherHealth {
  try {
    const health = classifyLauncherEntry(entry);
    // Both legacy forms retain ownership. Status and repair report Windows launchability.
    return health === "legacy" || health === "legacy-windows-script" ? "intact" : health;
  } catch (error) {
    // A shortcut that exists but cannot be read no longer proves what Keiko wrote.
    readFailureLog.record("launcher-shortcut", error, entry.path);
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

const MAX_CHECKED_SHORTCUTS = 256;

// An intact launcher record starts one of the installs listed elsewhere, so only records that
// need attention become entries.
export function collectLauncherCandidates(context: InstallInventoryScope): InstallSourceResult {
  const stateDir = existingStateDir(context);
  if (stateDir === undefined) {
    return skippedSource("launcher-records", "state-dir-absent", stateDirLocation(context));
  }
  const stateFile = stateFilePath(stateDir);
  const { shortcuts, issue } = inspectLauncherState(stateDir, {
    homedir: context.home,
    onWarn: () => undefined,
    onReadIssue: ({ error }): void => {
      if (error !== undefined) context.readFailureLog.record("launcher-state", error, stateFile);
    },
  });
  const candidates = shortcuts
    .slice(0, MAX_CHECKED_SHORTCUTS)
    .map((entry) => launcherCandidate(entry, context.readFailureLog))
    .filter((candidate): candidate is InstallCandidate => candidate !== undefined);
  if (issue !== undefined) {
    const finding = issue === "damaged" ? "launcher-state-damaged" : "launcher-state-unreadable";
    candidates.unshift({
      kind: "launcher-record",
      version: undefined,
      location: stateDir,
      identity: undefined,
      finding,
    });
  }
  const count = shortcuts.length - MAX_CHECKED_SHORTCUTS;
  return {
    candidates,
    skipped:
      count > 0
        ? [
            {
              source: "launcher-records",
              reason: "launcher-records-truncated",
              location: stateDir,
              count,
            },
          ]
        : [],
  };
}
