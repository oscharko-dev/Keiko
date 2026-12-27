// The owner-private question where PowerShell runs in Constrained Language Mode (ADR-0182 D8). No
// program can open a handle there, so permissions are read by path. What a path says is proven from the
// drive's root down:
//
// - Reading permissions by path never follows a link at the end of that path: it answers for the link.
// - The root is always itself. A real folder that is owned by a trusted account, and that lets nobody
//   else replace or remove an entry, rename it or turn it into a link, stays what it is, and so does the
//   way to its entries. What the program reads about an entry afterwards is therefore really about it.
// - So every folder on the way is judged by its own permissions, in that order, and the object last. An
//   object that passes cannot be exchanged by anybody else from then on: the identity Node reads after
//   the program is the identity of what was judged. (A handle opened before that keeps its access, here
//   as with the handle-bound proof.)
//
// Which path is judged decides everything, so it is the resolved one: links, substituted drives, mapped
// drives and short names above the object are followed first, and the folders really on the way are
// judged. The object itself is not followed; a link there is refused.
import { lstatSync, realpathSync } from "node:fs";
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

/** What Node reads by path; a seam for hermetic tests. Each may throw what Node throws. */
export interface WindowsPathReader {
  /** The identity of the object itself, a link not followed, or `undefined` when there is none. */
  readonly identity: (path: string) => WindowsPathIdentity | undefined;
  /** The resolved path of an existing folder. */
  readonly resolveFolder: (path: string) => string;
}

export const nodePathReader: WindowsPathReader = {
  identity: (path) => {
    const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (stat === undefined) return undefined;
    return { dev: stat.dev, ino: stat.ino, nlink: stat.nlink, link: stat.isSymbolicLink() };
  },
  resolveFolder: (path) => realpathSync.native(path),
};

export interface PathInspection {
  /** Reads the paths with Node, then gives the program that reads their permissions. */
  readonly program: () => ConstrainedPowerShellProgram;
  /** The facts, once the program answered for the account `userSid`. */
  readonly conclude: (stdout: string, userSid: string) => WindowsOwnerPrivateInspection;
}

// The attributes come after the permissions: an object that passes by its permissions can no longer be
// turned into a link by anybody else, so what it is then is what it was. Characters outside printable
// ASCII (the text of a conditional entry) become `?`, which the parser refuses, so no text can add a line.
const SOURCE = String.raw`$index = 0
foreach ($line in $input) {
  try {
    $p = decode $line
    $sddl = (Microsoft.PowerShell.Security\Get-Acl -LiteralPath $p -ErrorAction Stop).Sddl -replace '[^ -~]', '?'
    $attributes = [int](Microsoft.PowerShell.Management\Get-Item -LiteralPath $p -Force -ErrorAction Stop).Attributes
    emit "S|$index" $sddl
    "F|$index|$attributes"
  } catch { "E|$index" }
  $index += 1
}`;
const PREPARATION = [
  windowsModuleImport("Microsoft.PowerShell.Security"),
  windowsModuleImport("Microsoft.PowerShell.Management"),
].join("\n");

// Windows PowerShell drops a dot or white space at the end of a name and reads a colon as a stream, Node
// does not: the two would look at different objects.
const SAME_FOR_NODE_AND_WINDOWS = /^[A-Za-z]:\\(?:[^\\:]*[^\\:.\s](?<!\u0085)(?:\\|$))*$/u;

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
function parsePathFacts(lines: readonly string[], index: number): PathReading {
  const last = lines.at(-1);
  if (last === `E|${String(index)}` && lines.length === 1) return "permissions-unreadable";
  const attributes = new RegExp(String.raw`^F\|${String(index)}\|(\d{1,10})$`, "u").exec(
    last ?? "",
  )?.[1];
  const prefix = `S|${String(index)}|`;
  const parts = lines.slice(0, -1);
  if (attributes === undefined || !parts.every((part) => part.startsWith(prefix))) {
    throw new Error(OWNER_PRIVATE_OUTPUT_INVALID);
  }
  const sddl = parts.map((part) => part.slice(prefix.length)).join("");
  if (sddl === "") return "permissions-unreadable";
  return {
    attributes: Number(unsignedField(attributes)),
    // Text outside the grammar is judged like damaged bytes: refused, and repaired where that is due.
    descriptor: windowsDescriptorFromSddl(sddl) ?? new Uint8Array(),
  };
}

function parseObjects(stdout: string, count: number): readonly PathReading[] {
  const objects: PathReading[] = [];
  let open: string[] = [];
  for (const line of stdout.split("\n").slice(0, -1)) {
    open.push(line);
    if (line.startsWith("S|")) continue;
    objects.push(parsePathFacts(open, objects.length));
    open = [];
  }
  if (open.length > 0 || objects.length !== count) throw new Error(OWNER_PRIVATE_OUTPUT_INVALID);
  return objects;
}

/** A real folder in which nobody else may replace or remove an entry, and which nobody else may change. */
function keepsItsEntries(
  facts: PathReading | undefined,
  principal: WindowsDescriptorPrincipal,
): boolean {
  if (typeof facts !== "object") return false;
  const kind = facts.attributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT);
  const verdict = evaluateWindowsDirectorySecurityDescriptor(
    facts.descriptor,
    principal,
    "directory-ancestor",
  );
  return kind === FILE_ATTRIBUTE_DIRECTORY && verdict.kind === "owner-private";
}

/**
 * The folders that keep their entries and are themselves below such folders only. `ordered` names every
 * folder after the one it is in, which is also the order in which the program read them.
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
    if (reachable && keepsItsEntries(facts.get(path), principal)) trusted.add(path);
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

/** Everything known once the program answered. */
interface Reading {
  readonly identity: (path: string) => Answer<WindowsPathIdentity | undefined> | undefined;
  readonly objects: ReadonlyMap<string, PathReading | undefined>;
  readonly trusted: ReadonlySet<string>;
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
  const folder = win32Path.dirname(target.path);
  // A drive's root is in no folder.
  return folder === target.path || reading.trusted.has(folder)
    ? { kind: "facts", ...facts }
    : { kind: "untrusted-folder", facts };
}

function attempting(emitUnreadable: (error: unknown) => void): Attempt {
  return (read) => {
    try {
      return { value: read() };
    } catch (error) {
      emitUnreadable(error);
      return undefined;
    }
  };
}

// Windows prints the built-in Administrator and Guest accounts as `LA` and `LG`, which does not say of
// which computer or domain. For such a user nothing can be judged.
const BUILT_IN_ACCOUNT = /-50[01]$/u;

/** One inspection. `emitUnreadable` is told each time Node cannot read something. */
export function inspectByPath(
  paths: readonly string[],
  reader: WindowsPathReader,
  emitUnreadable: (error: unknown) => void,
  maxLineBytes: number,
): PathInspection {
  const attempt = attempting(emitUnreadable);
  let targets: readonly Target[] = [];
  let ordered: readonly string[] = [];

  return {
    program: (): ConstrainedPowerShellProgram => {
      targets = paths.map(
        (path) => attempt(() => locate(path, reader))?.value ?? unavailable("path-unreadable"),
      );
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
      const answers = parseObjects(stdout, ordered.length);
      const objects = new Map(ordered.map((path, index) => [path, answers[index]]));
      const reading: Reading = {
        identity: (path) => attempt(() => reader.identity(path)),
        objects,
        trusted: trustedFolders(ordered, objects, principal),
      };
      const judged = (target: Target): WindowsOwnerPrivateFacts =>
        target.kind === "found" && BUILT_IN_ACCOUNT.test(userSid)
          ? unavailable("account-ambiguous")
          : factsOf(target, reading);
      return { principal, files: targets.map(judged) };
    },
  };
}
