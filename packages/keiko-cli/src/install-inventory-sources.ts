// The bounded producers of the install inventory (#3618), apart from PATH
// (install-inventory-path.ts).
//
// Each producer reads one named place and nothing around it: the running entry from argv, the
// current project through the install-layout helpers, and the portable registration and launcher
// records in the runtime state folder through their own readers. The state folder is resolved as
// `keiko repair` resolves it, with an empty `KEIKO_STATE_DIR` counted as unset like the Activity Log
// writer does, and it is never created; when it does not exist, both state sources are skipped.
//
// A managed portable install is confirmed with `attestedPortableInstallRecord`, the check
// `keiko repair` runs. That check reads inside the registered portable root only, but there it
// verifies the payload: on Windows it hashes the installed files, which takes longer than the rest.

import { existsSync, lstatSync, readFileSync } from "node:fs";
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
  packageCandidate,
  packageRootOfCliEntry,
  pathApiFor,
  readPackageManifest,
  realPathOrSelf,
} from "./install-inventory-package.js";
import { hasBuiltKeikoLayout, localPackageRoot } from "./install-layout.js";
import {
  hashContent,
  LAUNCHER_STATE_VERSION,
  loadState,
  MAX_STATE_FILE_BYTES,
  type LauncherStateEntry,
} from "./launcher-state.js";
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

function stateDirLocation(context: InstallInventoryScope): string {
  const { env } = context;
  // `resolveStateDir` would turn an empty value into the working folder itself.
  const effective = env.KEIKO_STATE_DIR === "" ? { ...env, KEIKO_STATE_DIR: undefined } : env;
  return resolveStateDir(context.cwd, effective);
}

function existingStateDir(context: InstallInventoryScope): string | undefined {
  const stateDir = stateDirLocation(context);
  return existsSync(stateDir) ? stateDir : undefined;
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
    context.readFailureLog.record("portable-attestation", error, stateDir);
    return portableCandidate(registration, {
      finding: "portable-attestation-unavailable",
      location: undefined,
      identity: undefined,
    });
  }
  const layout = record?.layout;
  const managedRoot = layout === undefined ? undefined : record?.managedRoot;
  if (layout === undefined || managedRoot === undefined) {
    return portableCandidate(registration, {
      finding: "portable-root-unattested",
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
    readFailureLog.record("portable-registration", error, stateDir);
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

// `launcher-state.ts` keeps its file name private; this is the same fixed name in the state folder.
const LAUNCHER_STATE_FILE = "launcher-state.json";

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

type RawLauncherRecords = number | "damaged" | "unreadable" | undefined;

// A file that is not JSON is damage; a file Keiko may not or cannot read (EACCES, EIO) leaves the
// records unknown, as an unreadable portable registration does.
function launcherReadOutcome(error: unknown): "damaged" | "unreadable" {
  return error instanceof SyntaxError ? "damaged" : "unreadable";
}

// How many records the launcher state file holds, before `loadState` drops any; undefined when
// there is no file.
function rawLauncherRecordCount(
  stateFile: string,
  context: InstallInventoryScope,
): RawLauncherRecords {
  try {
    const stat = lstatSync(stateFile, { throwIfNoEntry: false });
    if (stat === undefined) return undefined;
    if (!stat.isFile() || stat.size > MAX_STATE_FILE_BYTES) return "damaged";
    const parsed: unknown = JSON.parse(readFileSync(stateFile, "utf8"));
    if (!isRecord(parsed) || parsed.version !== LAUNCHER_STATE_VERSION) return "damaged";
    return Array.isArray(parsed.entries) ? parsed.entries.length : "damaged";
  } catch (error) {
    context.readFailureLog.record("launcher-state", error, stateFile);
    return launcherReadOutcome(error);
  }
}

interface LoadedLauncherState {
  readonly entries: readonly LauncherStateEntry[];
  readonly warnings: number;
  readonly unreadable: boolean;
}

function loadLauncherState(
  stateDir: string,
  stateFile: string,
  context: InstallInventoryScope,
): LoadedLauncherState {
  let warnings = 0;
  try {
    const { entries } = loadState(stateDir, {
      homedir: context.home,
      onWarn: (): void => {
        // The reader's own message names paths; the inventory keeps only that it happened.
        warnings += 1;
      },
    });
    return { entries, warnings, unreadable: false };
  } catch (error) {
    // `loadState` is best-effort by contract; should it still throw, the records are unreadable.
    context.readFailureLog.record("launcher-state", error, stateFile);
    return {
      entries: [],
      warnings: warnings + 1,
      unreadable: launcherReadOutcome(error) === "unreadable",
    };
  }
}

// The reader warns about a file it cannot read or parse and about a record outside the approved
// folder, but it drops a file of another shape and a malformed record silently. The raw count is
// always taken, so a read failure is recorded, and comparing both counts makes silent damage visible.
function launcherStateFinding(
  stateFile: string,
  loaded: LoadedLauncherState,
  context: InstallInventoryScope,
): "launcher-state-damaged" | "launcher-state-unreadable" | undefined {
  const rawCount = rawLauncherRecordCount(stateFile, context);
  if (rawCount === "unreadable" || loaded.unreadable) return "launcher-state-unreadable";
  if (loaded.warnings > 0 || rawCount === "damaged") return "launcher-state-damaged";
  return rawCount !== undefined && rawCount !== loaded.entries.length
    ? "launcher-state-damaged"
    : undefined;
}

// An intact launcher record starts one of the installs listed elsewhere, so only records that
// need attention become entries.
export function collectLauncherCandidates(context: InstallInventoryScope): InstallSourceResult {
  const stateDir = existingStateDir(context);
  if (stateDir === undefined) {
    return skippedSource("launcher-records", "state-dir-absent", stateDirLocation(context));
  }
  const stateFile = pathApiFor(context.platform).join(stateDir, LAUNCHER_STATE_FILE);
  const loaded = loadLauncherState(stateDir, stateFile, context);
  const candidates = loaded.entries
    .map((entry) => launcherCandidate(entry, context.readFailureLog))
    .filter((candidate): candidate is InstallCandidate => candidate !== undefined);
  const finding = launcherStateFinding(stateFile, loaded, context);
  if (finding !== undefined) {
    candidates.unshift({
      kind: "launcher-record",
      version: undefined,
      location: stateDir,
      identity: undefined,
      finding,
    });
  }
  return { candidates, skipped: [] };
}
