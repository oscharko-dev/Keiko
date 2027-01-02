// The launch directory of a Keiko that runs inside its own program folder (ADR-0121 D9): the
// managed and in-place portable launches and the npm folder package declare it with this name, and
// keiko-cli starts such a Keiko without a default project. Duplicated on purpose (keiko-cli
// `portable-management.ts`): the server must not depend on the CLI; each side's tests pin the
// literal.
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { realpath } from "node:fs/promises";
import { dirname, isAbsolute, relative } from "node:path";
import { containsPath } from "@oscharko-dev/keiko-git";
import { keikoDataFolders, windowsScratchFolders } from "./keiko-data-folders.js";

export const PROGRAM_FOLDER_LAUNCH_ENV = "KEIKO_LAUNCH_FROM_PROGRAM_FOLDER";

/** Whether this process was launched from Keiko's own program folder, which is never a project. */
export function launchedFromProgramFolder(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  return env[PROGRAM_FOLDER_LAUNCH_ENV] === "1";
}

type SystemName =
  | { readonly kind: "named"; readonly name: string }
  | { readonly kind: "missing" }
  | { readonly kind: "failed" };

// How the operating system itself names a path that exists: links followed and, on Windows, a
// short 8.3 name written out, which the JavaScript resolution leaves as it is. A path that does not
// exist has no other name (`missing`); any other failure (access denied, a link loop, ...) is
// `failed`, which the denying checks read as "cannot be shown to be outside". This pure predicate
// has no diagnostic port; the denial it causes is recorded by its callers on the existing
// body-free workspace-root denial line.
function resolveSystemName(path: string): SystemName {
  try {
    return { kind: "named", name: realpathSync.native(path) };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? { kind: "missing" } : { kind: "failed" };
  }
}

// The same question asked without blocking the event loop: an unresponsive share holds a worker
// thread, never the BFF's other requests.
async function resolveSystemNameAsync(path: string): Promise<SystemName> {
  try {
    return { kind: "named", name: await realpath(path) };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? { kind: "missing" } : { kind: "failed" };
  }
}

function systemName(path: string): string | undefined {
  const resolved = resolveSystemName(path);
  return resolved.kind === "named" ? resolved.name : undefined;
}

// The system's name of a launch directory, kept per directory: the working directory of a running
// Keiko does not change. A launch directory that cannot be resolved is refused as it was given, and
// only for this call: a passing failure (a share not yet mounted, a scan holding the folder) must
// not fix the lexical spelling for the life of the process, or a later link or short-name spelling
// of the folder would never be compared by its system name again.
const launchDirectoryNames = new Map<string, string>();

function launchDirectoryName(directory: string): string {
  const known = launchDirectoryNames.get(directory);
  if (known !== undefined) return known;
  const name = systemName(directory);
  if (name === undefined) return directory;
  launchDirectoryNames.set(directory, name);
  return name;
}

// The same name for an asynchronous caller: a launch directory on an unresponsive mount is asked of a
// worker thread, never of the event loop. A failure is not remembered, exactly as above.
async function launchDirectoryNameAsync(directory: string): Promise<string> {
  const known = launchDirectoryNames.get(directory);
  if (known !== undefined) return known;
  const resolved = await resolveSystemNameAsync(directory);
  if (resolved.kind !== "named") return directory;
  launchDirectoryNames.set(directory, resolved.name);
  return resolved.name;
}

/**
 * Whether an absolute path is Keiko's own program folder or lies inside it. A launcher that
 * declares the program folder starts Keiko with that folder as its working directory, so the
 * working directory names it. The folder holds the program files and, in a team package, the
 * gateway configuration with its token: the read surface refuses it as a root exactly as it refuses
 * Keiko's state folders, so it is never a window's starting folder (ADR-0121 D9). A relative path is
 * not judged: it belongs to a root that was admitted on its own.
 *
 * A path can spell the same folder another way (through a link, or as a Windows short name), so a
 * path that exists is also compared by the name the operating system gives it.
 */
export function insideProgramFolder(
  path: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
  launchDirectory: string = process.cwd(),
): boolean {
  return programFolderDenial(path, env, launchDirectory, lazySystemName(path)) !== undefined;
}

/** Why a path inside Keiko's own installation is refused: a closed value, never the path. */
export type InstallationDenialCause =
  "program-folder" | "installation-payload" | "keiko-data-folder" | "unresolvable-name";

// The operating system's name of a path, asked at most once per judgement and only when a check
// reaches it: the layout checks answer first, and the program-folder and payload checks of one
// request share the single resolution.
function lazySystemName(path: string): () => SystemName {
  let resolved: SystemName | undefined;
  return (): SystemName => (resolved ??= resolveSystemName(path));
}

function programFolderDenial(
  path: string,
  env: Readonly<Record<string, string | undefined>>,
  launchDirectory: string,
  name: () => SystemName,
  folderOf: () => string = () => launchDirectoryName(launchDirectory),
): InstallationDenialCause | undefined {
  if (!launchedFromProgramFolder(env) || !isAbsolute(path)) return undefined;
  const folder = folderOf();
  if (containsPath(launchDirectory, path) || containsPath(folder, path)) return "program-folder";
  const resolved = name();
  if (resolved.kind === "failed") return "unresolvable-name";
  return resolved.kind === "named" && containsPath(folder, resolved.name)
    ? "program-folder"
    : undefined;
}

// The entries of an installation's payload folder `system/Keiko` (keiko-cli `portable-shared.ts`
// `layoutFor`, built by `scripts/build-standalone-package.mjs`): the app and runtime folders, the
// portable marker folder, and the macOS bundle. Duplicated on purpose like the launch declaration:
// the server must not depend on the CLI, and keiko-cli's `portable-shared.test.ts` feeds the real
// layout into `insideInstallationPayload`.
const PAYLOAD_ENTRIES: readonly string[] = ["app", "runtime", ".portable", "Keiko.app"];

function startsAt(segments: readonly string[], index: number, names: readonly string[]): boolean {
  return names.every((name, offset) => segments[index + offset] === name);
}

// A Windows path (a drive letter, a backslash or a UNC share) names a case-insensitive file system;
// a POSIX path keeps its case, so `~/code/system/keiko/app` is a person's folder there.
function windowsShaped(path: string): boolean {
  return /^[A-Za-z]:[\\/]/u.test(path) || path.includes("\\");
}

function layoutNamesPayload(path: string): boolean {
  if (!isAbsolute(path) && !windowsShaped(path)) return false;
  const fold = windowsShaped(path) || process.platform === "win32";
  return namesInstallationPayload(
    path.split(/[\\/]+/u).filter((part) => part !== ""),
    fold,
  );
}

// Git supplies slash-separated segments. A literal backslash in a POSIX name stays in its segment.
export function namesInstallationPayload(
  parts: readonly string[],
  fold = process.platform === "win32",
): boolean {
  const spell = (name: string): string => (fold ? name.toLowerCase() : name);
  const segments = fold ? parts.map(spell) : parts;
  const entries = new Set(PAYLOAD_ENTRIES.map(spell));
  const npmPackage = ["node_modules", "@oscharko-dev", "keiko"];
  const payload = ["system", "Keiko"].map(spell);
  return segments.some((_, index) => {
    if (startsAt(segments, index, npmPackage)) return true;
    const entry = segments[index + 2];
    return startsAt(segments, index, payload) && entry !== undefined && entries.has(entry);
  });
}

/**
 * Whether an absolute path lies inside the program files of any Keiko installation, judged by the
 * folder layout alone: the standalone and in-place payload `system/Keiko/{app,runtime,.portable,
 * Keiko.app}` and the npm folder's `node_modules/@oscharko-dev/keiko`. The launch declaration only
 * knows the running installation, so a project row left in the shared state folder by an older
 * installation (or one registered from another one) is recognised here instead (ADR-0121 D9). Both
 * separators are read; letter case is ignored only for a Windows-shaped path (drive letter,
 * backslash, UNC share) and on a Windows host, so a lower-case POSIX folder is never mistaken for a
 * payload. A path that exists is also judged by the name the operating system gives it, so a link to
 * a payload is caught, and a path whose name cannot be resolved for another reason than not existing is
 * refused. A relative path is not judged.
 */
export function insideInstallationPayload(path: string): boolean {
  return payloadDenial(path, lazySystemName(path)) !== undefined;
}

function payloadDenial(path: string, name: () => SystemName): InstallationDenialCause | undefined {
  if (layoutNamesPayload(path)) return "installation-payload";
  if (!isAbsolute(path)) return undefined;
  const resolved = name();
  if (resolved.kind === "failed") return "unresolvable-name";
  return resolved.kind === "named" && resolved.name !== path && layoutNamesPayload(resolved.name)
    ? "installation-payload"
    : undefined;
}

/**
 * Which part of Keiko's own installation, if any, refuses an absolute path: its program folder, the
 * payload of any installation, or a name the operating system could not give (refused, never read as
 * outside). One resolution of the path serves every check, so a denial costs one `realpath`, and the
 * closed cause is what a caller records on the body-free workspace-root denial line.
 */
export function installationDenialCause(
  path: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
  launchDirectory: string = process.cwd(),
): InstallationDenialCause | undefined {
  const name = lazySystemName(path);
  return (
    programFolderDenial(path, env, launchDirectory, name) ??
    payloadDenial(path, name) ??
    dataFolderDenial(path, name)
  );
}

// Keiko's own data folders (runtime state, UI data, memory) refuse a root that is one of them, lies
// inside one, or holds one (#4847). Compared by spelling and, for a path that exists, by the name
// the operating system gives it.
function dataFolderDenial(
  path: string,
  name: () => SystemName,
): InstallationDenialCause | undefined {
  if (!isAbsolute(path)) return undefined;
  if (overlapsKeikoDataFolder(path, undefined)) return "keiko-data-folder";
  const resolved = name();
  if (resolved.kind === "failed") return "unresolvable-name";
  const systemPath = resolved.kind === "named" ? resolved.name : undefined;
  return overlapsKeikoDataFolder(path, systemPath) ? "keiko-data-folder" : undefined;
}

/**
 * `installationDenialCause` for a caller that is already asynchronous. The lexical checks answer
 * first and need no filesystem; only a path they leave open is resolved, and that resolution is
 * asynchronous, so a slow mount delays this request alone. The verdict is the synchronous one:
 * links are followed, and a name the system cannot give is refused.
 */
export async function installationDenialCauseAsync(
  path: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
  launchDirectory: string = process.cwd(),
): Promise<InstallationDenialCause | undefined> {
  const folder = launchedFromProgramFolder(env)
    ? await launchDirectoryNameAsync(launchDirectory)
    : launchDirectory;
  const judge = (name: () => SystemName): InstallationDenialCause | undefined =>
    programFolderDenial(path, env, launchDirectory, name, () => folder) ??
    payloadDenial(path, name);
  const lexical = judge(() => ({ kind: "missing" }));
  if (lexical !== undefined || !isAbsolute(path)) return lexical;
  // Resolved first, so the causes come in the synchronous order: program folder, payload, data.
  const resolved = await resolveSystemNameAsync(path);
  return judge(() => resolved) ?? (await dataFolderDenialAsync(path, resolved));
}

/**
 * Chat metadata may live under the program folder (ADR-0121 D9), even on a first launch, so data is
 * checked on its own. A folder that only holds the Windows scratch folder keeps a Chat too: every
 * Windows home folder does, and a first Chat from there grants no file access. Inside it, and for
 * every other data folder, the full rule applies.
 */
export async function chatDataFolderDenial(
  path: string,
): Promise<InstallationDenialCause | undefined> {
  const scratch = windowsScratchFolders();
  const folders = keikoDataFolders().filter((folder) => !scratch.includes(folder));
  if (await insideKeikoDataFolderAsync(path, scratch)) return "keiko-data-folder";
  return dataFolderDenialAsync(path, await resolveSystemNameAsync(path), folders);
}

// The data-folder rule once the path's own system name is known: an unresolvable name is refused.
async function dataFolderDenialAsync(
  path: string,
  resolved: SystemName,
  folders?: readonly string[],
): Promise<InstallationDenialCause | undefined> {
  if (await overlapsKeikoDataFolderAsync(path, undefined, folders)) return "keiko-data-folder";
  if (resolved.kind === "failed") return "unresolvable-name";
  const systemPath = resolved.kind === "named" ? resolved.name : undefined;
  const overlapping = await overlapsKeikoDataFolderAsync(path, systemPath, folders);
  return overlapping ? "keiko-data-folder" : undefined;
}

// The operating-system names a data folder has had (links followed, Windows short names written
// out). The name is asked again on every check, so a re-pointed link protects its new target; the
// earlier names stay, because the running server still holds what it opened there. A folder that
// does not exist yet, or cannot be resolved, adds nothing; the lexical comparison still applies, so
// this never admits a path.
const dataFolderNames = new Map<string, Set<string>>();

function folderNames(folder: string, resolved: SystemName): readonly string[] {
  const names = dataFolderNames.get(folder) ?? new Set([folder]);
  if (resolved.kind === "named") names.add(resolved.name);
  dataFolderNames.set(folder, names);
  return [...names];
}

function folderSystemNames(folder: string): readonly string[] {
  return folderNames(folder, resolveSystemName(folder));
}

async function folderSystemNamesAsync(folder: string): Promise<readonly string[]> {
  return folderNames(folder, await resolveSystemNameAsync(folder));
}

/**
 * Every name each data folder has had, resolved now. The composition calls it so a link re-pointed
 * before the first root check still protects what the server opened at startup.
 */
export function keikoDataFolderNames(folders: readonly string[] = keikoDataFolders()): string[] {
  return [...new Set(folders.flatMap(folderSystemNames))];
}

/**
 * The folder of the UI database, when it is a data folder of its own: it also holds the gateway
 * configuration and the managed checkouts. The home folder, or a folder that holds it, never becomes
 * one through this rule, or every folder the person owns would be refused; project registration and
 * seeding still apply their own UI database rule there.
 */
export function uiDatabaseFolder(uiDbPath: string, home: string = homedir()): string | undefined {
  const folder = dirname(uiDbPath);
  const holdsHome = containsPath(systemName(folder) ?? folder, systemName(home) ?? home);
  return holdsHome ? undefined : folder;
}

// A data folder that lies in a `.keiko` folder below a folder is the designed layout of a Keiko
// started there (`keiko start` keeps `<start folder>/.keiko`, also in a package of a larger
// repository): the folder stays the person's project, and `.keiko` itself stays refused by the
// sensitive-path deny list for every read, write and tool, and by the native kernel profile for
// every command (#4847). The `.keiko` segment must be spelled exactly, except on Windows, whose
// volumes ignore case.
function inKeikoRuntimeRoot(folder: string, holder: string): boolean {
  return relative(holder, folder)
    .split(/[\\/]/u)
    .some((segment) =>
      process.platform === "win32" ? segment.toLowerCase() === ".keiko" : segment === ".keiko",
    );
}

function overlaps(folder: string, path: string): boolean {
  if (containsPath(folder, path)) return true;
  return containsPath(path, folder) && !inKeikoRuntimeRoot(folder, path);
}

// Whether one of a data folder's names is, lies inside or holds the path under either of the path's
// names.
function namesOverlap(
  names: readonly string[],
  path: string,
  pathName: string | undefined,
): boolean {
  return names.some(
    (name) => overlaps(name, path) || (pathName !== undefined && overlaps(name, pathName)),
  );
}

/**
 * Whether an absolute path is one of Keiko's data folders, lies inside one, or contains one. Both
 * the given spellings and the operating system's names are compared; `pathName` is the path's own
 * system name when the caller has one. A relative path is not judged: it belongs to a root that was
 * admitted on its own.
 */
export function overlapsKeikoDataFolder(
  path: string,
  pathName: string | undefined,
  folders: readonly string[] = keikoDataFolders(),
): boolean {
  if (!isAbsolute(path)) return false;
  return folders.some((folder) => namesOverlap(folderSystemNames(folder), path, pathName));
}

/** `overlapsKeikoDataFolder` for an asynchronous caller: folder names never block the event loop. */
export async function overlapsKeikoDataFolderAsync(
  path: string,
  pathName: string | undefined,
  folders: readonly string[] = keikoDataFolders(),
): Promise<boolean> {
  if (!isAbsolute(path)) return false;
  const names = await Promise.all(folders.map(folderSystemNamesAsync));
  return names.some((folderName) => namesOverlap(folderName, path, pathName));
}

/**
 * Whether an absolute path is one of Keiko's data folders or lies inside one (never "holds one"):
 * the question for a place a new folder is created in, such as a clone's parent. Links are followed.
 */
export async function insideKeikoDataFolderAsync(
  path: string,
  folders: readonly string[] = keikoDataFolders(),
): Promise<boolean> {
  if (!isAbsolute(path)) return false;
  // A parent that cannot be resolved is judged by its spelling; the caller's own checks refuse a
  // parent that does not exist.
  const resolved = await resolveSystemNameAsync(path);
  const pathName = resolved.kind === "named" ? resolved.name : path;
  const names = (await Promise.all(folders.map(folderSystemNamesAsync))).flat();
  return names.some((name) => containsPath(name, path) || containsPath(name, pathName));
}

/**
 * Whether a folder holds any of Keiko's data folders, its own `.keiko` runtime root included: such a
 * folder is where Keiko was started, so it is never made the default project by itself, though the
 * person may still choose it (#4847).
 */
export function holdsKeikoDataFolder(
  path: string,
  folders: readonly string[] = keikoDataFolders(),
): boolean {
  if (!isAbsolute(path)) return false;
  // The launch path itself can be a link or short name. Keep the lexical comparisons too:
  // state can be announced before it exists, and a link below the launch folder can point out.
  const resolved = systemName(path) ?? path;
  const holds = (folder: string): boolean =>
    containsPath(path, folder) || (path !== resolved && containsPath(resolved, folder));
  return folders.some((folder) => folderSystemNames(folder).some(holds));
}
