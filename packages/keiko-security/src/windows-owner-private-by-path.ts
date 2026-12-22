// The owner-private question where PowerShell runs in Constrained Language Mode (ADR-0182 D8). No
// program can open a handle there, so the permissions are read by path, for the drive's root and every
// folder down to the object. A path proves something only while it cannot be pointed at another object:
//
// - The folders on the way. Windows renames no folder while something below it is open, so Node keeps
//   one object of every inspected folder open until the answer is judged. A folder's own permissions are
//   then really its own, and they must let nobody else replace an entry in it.
// - The object itself, which Windows does let somebody rename while it is open. For that a new entry in
//   its folder is needed, so nobody else may add one there, not even a subfolder.
//
// Which path is judged decides everything, so it is the resolved one: links, substituted drives, mapped
// drives and short names above the object are followed first, and the folders really on the way are
// judged. The object itself is not followed; a link there is refused.
import { closeSync, fstatSync, lstatSync, openSync, realpathSync } from "node:fs";
import { win32 as win32Path } from "node:path";
import {
  FILE_ATTRIBUTE_DIRECTORY,
  FILE_ATTRIBUTE_REPARSE_POINT,
  OWNER_PRIVATE_OUTPUT_INVALID,
  unsignedField,
  type WindowsObjectFacts,
  type WindowsOwnerPrivateFacts,
  type WindowsOwnerPrivateInspection,
  type WindowsUnavailableCause,
} from "./windows-owner-private-facts.js";
import {
  constrainedInputLine,
  windowsModuleImport,
  type ConstrainedPowerShellProgram,
} from "./windows-powershell-program.js";
import { windowsDescriptorFromSddl } from "./windows-sddl.js";
import {
  evaluateWindowsDirectorySecurityDescriptor,
  type WindowsDescriptorPrincipal,
} from "./windows-security-descriptor.js";

/** The object a path names now, as Node sees it. */
export interface WindowsPathIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly nlink: bigint;
  /** Whether the object is a link of any kind, which is not followed. */
  readonly link: boolean;
}

/** An object Node keeps open. */
export interface WindowsHeldObject {
  readonly identity: Pick<WindowsPathIdentity, "dev" | "ino">;
  readonly release: () => void;
}

/** What Node reads by path; a seam for hermetic tests. Each may throw what Node throws. */
export interface WindowsPathReader {
  /** The identity of the object itself, a link not followed, or `undefined` when there is none. */
  readonly identity: (path: string) => WindowsPathIdentity | undefined;
  /** The resolved path of an existing folder. */
  readonly resolveFolder: (path: string) => string;
  /** Opens a file or folder. */
  readonly hold: (path: string) => WindowsHeldObject;
}

export const nodePathReader: WindowsPathReader = {
  identity: (path) => {
    const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (stat === undefined) return undefined;
    return { dev: stat.dev, ino: stat.ino, nlink: stat.nlink, link: stat.isSymbolicLink() };
  },
  resolveFolder: (path) => realpathSync.native(path),
  hold: (path) => {
    const descriptor = openSync(path, "r");
    const release = (): void => {
      closeSync(descriptor);
    };
    try {
      const { dev, ino } = fstatSync(descriptor, { bigint: true });
      return { identity: { dev, ino }, release };
    } catch (error) {
      release();
      throw error;
    }
  },
};

export interface PathInspection {
  /** Reads and opens the paths with Node, then gives the program that reads their permissions. */
  readonly program: () => ConstrainedPowerShellProgram;
  /** The facts, once the program answered for the account `userSid`. */
  readonly conclude: (stdout: string, userSid: string) => WindowsOwnerPrivateInspection;
  /** Closes what Node opened. Call it when the question ended, whatever became of it. */
  readonly release: () => void;
}

// The attributes are read before and after the permissions and both answers count: Get-Acl follows a
// link, so an object that was one at either moment must show it. Characters outside printable ASCII
// (the text of a conditional entry) become `?`, which the parser refuses, so no text can add a line.
const SOURCE = String.raw`$index = 0
foreach ($line in $input) {
  try {
    $p = decode $line
    $before = [int](Microsoft.PowerShell.Management\Get-Item -LiteralPath $p -Force -ErrorAction Stop).Attributes
    $sddl = (Microsoft.PowerShell.Security\Get-Acl -LiteralPath $p -ErrorAction Stop).Sddl -replace '[^ -~]', '?'
    $after = [int](Microsoft.PowerShell.Management\Get-Item -LiteralPath $p -Force -ErrorAction Stop).Attributes
    emit "S|$index" $sddl
    "F|$index|" + ($before -bor $after)
  } catch { "E|$index" }
  $index += 1
}`;
const PREPARATION = [
  windowsModuleImport("Microsoft.PowerShell.Security"),
  windowsModuleImport("Microsoft.PowerShell.Management"),
].join("\n");

// Windows drops a dot or a space at the end of a name and reads a colon as a stream, Node does not: the
// two would look at different objects.
const SAME_FOR_NODE_AND_WINDOWS = /^[A-Za-z]:\\(?:[^\\:]*[^\\:. ](?:\\|$))*$/u;

/** What Node could establish about one path before the program ran. */
type Target =
  | { readonly kind: "unavailable"; readonly cause: WindowsUnavailableCause }
  | { readonly kind: "found"; readonly path: string; readonly before: WindowsPathIdentity };

interface Answer<Value> {
  readonly value: Value;
}
/** Answers what `read` returns, or reports why Node could not read. */
type Attempt = <Value>(read: () => Value) => Answer<Value> | undefined;

function unavailable(
  cause: WindowsUnavailableCause,
): Extract<WindowsOwnerPrivateFacts & Target, { kind: "unavailable" }> {
  return { kind: "unavailable", cause };
}

function locate(path: string, reader: WindowsPathReader): Target {
  const requested = win32Path.normalize(path);
  if (reader.identity(requested) === undefined) return unavailable("missing");
  const folder = reader.resolveFolder(win32Path.dirname(requested));
  const resolved = win32Path.join(folder, win32Path.basename(requested));
  if (!SAME_FOR_NODE_AND_WINDOWS.test(resolved)) return unavailable("path-unsupported");
  const before = reader.identity(resolved);
  return before === undefined ? unavailable("missing") : { kind: "found", path: resolved, before };
}

/** Every folder above `path`, the drive's root first. */
function foldersAbove(path: string): readonly string[] {
  const folders: string[] = [];
  for (let at = path; win32Path.dirname(at) !== at; at = win32Path.dirname(at)) {
    folders.unshift(win32Path.dirname(at));
  }
  return folders;
}

function sameObject(
  one: Pick<WindowsPathIdentity, "dev" | "ino">,
  other: Pick<WindowsPathIdentity, "dev" | "ino"> | undefined,
): boolean {
  return one.dev === other?.dev && one.ino === other.ino;
}

// `held`: the folders on the way stay what they are until the release.
type FolderHold = "held" | "linked" | "replaced" | "unreadable";

// The object must have been opened through the real folders, not through a link that somebody put in the
// place of one. Whoever does that must show the link for the identity and the real folder for the walk,
// each time, so the two are asked in turn.
const HOLD_CHECKS = 5;

function holdState(path: string, held: WindowsHeldObject, reader: WindowsPathReader): FolderHold {
  const above = foldersAbove(path);
  for (let check = 0; check < HOLD_CHECKS; check += 1) {
    if (!sameObject(held.identity, reader.identity(path))) return "replaced";
    if (above.some((folder) => reader.identity(folder)?.link !== false)) return "linked";
  }
  return "held";
}

/** Keeps one object of every folder open, and says for each folder whether that fixes the way to it. */
function holdFolders(
  targets: readonly Target[],
  reader: WindowsPathReader,
  attempt: Attempt,
  opened: WindowsHeldObject[],
): ReadonlyMap<string, FolderHold> {
  const folders = new Map<string, FolderHold>();
  for (const target of targets) {
    // A link is refused whatever else is known, and opening it would open something else.
    if (target.kind !== "found" || target.before.link) continue;
    const folder = win32Path.dirname(target.path);
    // One that was replaced or cannot be opened says nothing about its neighbours.
    const known = folders.get(folder);
    if (known === "held" || known === "linked") continue;
    const state = attempt(() => {
      const held = reader.hold(target.path);
      opened.push(held);
      return holdState(target.path, held, reader);
    });
    folders.set(folder, state?.value ?? "unreadable");
  }
  return folders;
}

/** Every folder on the way to each path before the path itself, each object once. */
function pathsFromTheRoot(targets: readonly Target[]): readonly string[] {
  const ordered = new Set<string>();
  for (const target of targets) {
    if (target.kind !== "found") continue;
    for (const entry of [...foldersAbove(target.path), target.path]) ordered.add(entry);
  }
  return [...ordered];
}

interface PathFacts {
  readonly attributes: number;
  readonly descriptor: Uint8Array;
}

/** What the program read about one object, or why there is nothing to judge. */
type PathReading = PathFacts | WindowsUnavailableCause;

/** One object's lines: its descriptor text in parts, then its attributes; or `E` for neither. */
function parsePathFacts(lines: readonly string[], index: number, userSid: string): PathReading {
  const last = lines.at(-1);
  if (last === `E|${String(index)}` && lines.length === 1) return "permissions-unreadable";
  const attributes = new RegExp(`^F\\|${String(index)}\\|(\\d{1,10})$`, "u").exec(last ?? "")?.[1];
  const prefix = `S|${String(index)}|`;
  const parts = lines.slice(0, -1);
  if (attributes === undefined || !parts.every((part) => part.startsWith(prefix))) {
    throw new Error(OWNER_PRIVATE_OUTPUT_INVALID);
  }
  const sddl = parts.map((part) => part.slice(prefix.length)).join("");
  const descriptor = windowsDescriptorFromSddl(sddl, userSid);
  if (descriptor === "ambiguous-account") return "account-ambiguous";
  return {
    attributes: Number(unsignedField(attributes)),
    // Text outside the grammar is judged like damaged bytes: refused, and repaired where that is due.
    descriptor: descriptor ?? new Uint8Array(),
  };
}

function parseObjects(stdout: string, count: number, userSid: string): readonly PathReading[] {
  const objects: PathReading[] = [];
  let open: string[] = [];
  for (const line of stdout.split("\n").slice(0, -1)) {
    open.push(line);
    if (line.startsWith("S|")) continue;
    objects.push(parsePathFacts(open, objects.length, userSid));
    open = [];
  }
  if (open.length > 0 || objects.length !== count) throw new Error(OWNER_PRIVATE_OUTPUT_INVALID);
  return objects;
}

/** A real folder that the policy accepts: `directory-ancestor` or, for new entries too, `-parent`. */
function acceptedFolder(
  facts: PathReading | undefined,
  principal: WindowsDescriptorPrincipal,
  policy: "directory-ancestor" | "directory-parent",
): boolean {
  if (typeof facts !== "object") return false;
  const kind = facts.attributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT);
  return (
    kind === FILE_ATTRIBUTE_DIRECTORY &&
    evaluateWindowsDirectorySecurityDescriptor(facts.descriptor, principal, policy).kind ===
      "owner-private"
  );
}

/**
 * The folders in which nobody else may replace, rename or remove an entry, and which are themselves
 * below such folders only.
 */
function trustedFolders(
  ordered: readonly string[],
  facts: ReadonlyMap<string, PathReading | undefined>,
  principal: WindowsDescriptorPrincipal,
): ReadonlySet<string> {
  const trusted = new Set<string>();
  for (const path of ordered) {
    const parent = win32Path.dirname(path);
    const reachable = parent === path || trusted.has(parent);
    if (reachable && acceptedFolder(facts.get(path), principal, "directory-ancestor")) {
      trusted.add(path);
    }
  }
  return trusted;
}

function objectFacts(
  read: PathFacts,
  before: WindowsPathIdentity,
  after: WindowsPathIdentity,
): WindowsObjectFacts {
  return {
    ...read,
    // Node saw a link even if the program came at a moment without one.
    attributes:
      before.link || after.link ? read.attributes | FILE_ATTRIBUTE_REPARSE_POINT : read.attributes,
    volumeSerial: after.dev,
    fileIndex: after.ino,
    // The larger number: a second name that existed at either moment counts.
    links: Number(before.nlink > after.nlink ? before.nlink : after.nlink),
  };
}

/** What the folder of an object says about the facts read by its path. */
type FolderTrust = FolderHold | "open-to-others";

/** Everything known once the program answered. */
interface Reading {
  readonly identity: (path: string) => Answer<WindowsPathIdentity | undefined> | undefined;
  readonly objects: ReadonlyMap<string, PathReading | undefined>;
  readonly folderTrust: (folder: string) => FolderTrust;
}

function factsOf(target: Target, reading: Reading): WindowsOwnerPrivateFacts {
  if (target.kind === "unavailable") return target;
  const after = reading.identity(target.path);
  if (after === undefined) return unavailable("path-unreadable");
  if (after.value === undefined || !sameObject(target.before, after.value)) {
    return { kind: "replaced" };
  }
  const read = reading.objects.get(target.path) ?? "permissions-unreadable";
  if (typeof read !== "object") return unavailable(read);
  const facts = objectFacts(read, target.before, after.value);
  // A link is refused by its attributes; a drive's root has no folder that could be changed.
  const folder = win32Path.dirname(target.path);
  return target.before.link || folder === target.path
    ? { kind: "facts", ...facts }
    : factsBelow(reading.folderTrust(folder), facts);
}

function factsBelow(folder: FolderTrust, facts: WindowsObjectFacts): WindowsOwnerPrivateFacts {
  if (folder === "held") return { kind: "facts", ...facts };
  if (folder === "unreadable") return unavailable("path-unreadable");
  return folder === "replaced" ? { kind: "replaced" } : { kind: "untrusted-folder", facts };
}

/** `holds`, but `held` only for a folder in which nobody else may change or add an entry. */
function folderTrust(
  ordered: readonly string[],
  objects: ReadonlyMap<string, PathReading | undefined>,
  principal: WindowsDescriptorPrincipal,
  holds: ReadonlyMap<string, FolderHold>,
): (folder: string) => FolderTrust {
  const trusted = trustedFolders(ordered, objects, principal);
  return (folder) => {
    const hold = holds.get(folder) ?? "unreadable";
    if (hold !== "held") return hold;
    const keeps =
      trusted.has(folder) && acceptedFolder(objects.get(folder), principal, "directory-parent");
    return keeps ? "held" : "open-to-others";
  };
}

function attempting(unreadable: (error: unknown) => void): Attempt {
  return (read) => {
    try {
      return { value: read() };
    } catch (error) {
      unreadable(error);
      return undefined;
    }
  };
}

/** One inspection. `unreadable` is told each time Node cannot read or open something. */
export function inspectByPath(
  paths: readonly string[],
  reader: WindowsPathReader,
  unreadable: (error: unknown) => void,
  maxLineBytes: number,
): PathInspection {
  const attempt = attempting(unreadable);
  const opened: WindowsHeldObject[] = [];
  let targets: readonly Target[] = [];
  let ordered: readonly string[] = [];
  let holds: ReadonlyMap<string, FolderHold> = new Map();

  return {
    program: (): ConstrainedPowerShellProgram => {
      targets = paths.map(
        (path) => attempt(() => locate(path, reader))?.value ?? unavailable("path-unreadable"),
      );
      holds = holdFolders(targets, reader, attempt, opened);
      ordered = pathsFromTheRoot(targets);
      return {
        preparation: PREPARATION,
        source: SOURCE,
        input: ordered.map(constrainedInputLine).join(""),
        maxOutputBytes: maxLineBytes * (ordered.length + 1),
      };
    },
    conclude: (stdout, userSid): WindowsOwnerPrivateInspection => {
      // The token's default owner is not readable here. Assuming the user is the stricter answer: an
      // object owned by Administrators is then refused for an elevated process too.
      const principal = { userSid, tokenOwnerSid: userSid };
      const answers = parseObjects(stdout, ordered.length, userSid);
      const objects = new Map(ordered.map((path, index) => [path, answers[index]]));
      const reading: Reading = {
        identity: (path) => attempt(() => reader.identity(path)),
        objects,
        folderTrust: folderTrust(ordered, objects, principal, holds),
      };
      return { principal, files: targets.map((target) => factsOf(target, reading)) };
    },
    release: (): void => {
      for (const held of opened.splice(0)) held.release();
    },
  };
}
