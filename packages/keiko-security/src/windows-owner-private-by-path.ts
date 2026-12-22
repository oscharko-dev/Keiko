// The owner-private question where PowerShell runs in Constrained Language Mode (ADR-0182 D8). No
// program can open a handle there, so the facts are read by path instead, for the drive's root and
// every folder down to the object. They count only where nobody else may replace any folder on the
// way: such a path keeps naming the object that was inspected.
//
// Which path is judged decides everything, so it is the resolved one: links, substituted drives, mapped
// drives and short names above the object are followed first, and the folders really on the way are
// judged. The object itself is not followed; a link there is refused by its attributes.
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
}

/** What Node reads by path; a seam for hermetic tests. */
export interface WindowsPathReader {
  /** The identity of the object itself, a link not followed, or `undefined` when there is none. */
  readonly identity: (path: string) => WindowsPathIdentity | undefined;
  /** The resolved path of an existing folder, or `undefined` when it cannot be resolved. */
  readonly resolveFolder: (path: string) => string | undefined;
}

export const nodePathReader: WindowsPathReader = {
  identity: (path) => lstatSync(path, { bigint: true, throwIfNoEntry: false }),
  resolveFolder: (path) => realpathSync.native(path),
};

export interface PathInspection {
  /** Reads the paths with Node, then gives the program that reads their permissions. */
  readonly program: () => ConstrainedPowerShellProgram;
  /** The facts, once the program answered for the account `userSid`. */
  readonly conclude: (stdout: string, userSid: string) => WindowsOwnerPrivateInspection;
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

interface Target {
  /** The resolved path, or `undefined` when there is no object to inspect. */
  readonly path: string | undefined;
  readonly before: WindowsPathIdentity | undefined;
}

const NO_TARGET: Target = { path: undefined, before: undefined };

function locate(path: string, reader: WindowsPathReader): Target {
  const requested = win32Path.normalize(path);
  if (reader.identity(requested) === undefined) return NO_TARGET;
  const folder = reader.resolveFolder(win32Path.dirname(requested));
  if (folder === undefined) return NO_TARGET;
  const resolved = win32Path.join(folder, win32Path.basename(requested));
  if (!SAME_FOR_NODE_AND_WINDOWS.test(resolved)) return NO_TARGET;
  return { path: resolved, before: reader.identity(resolved) };
}

/** Every folder on the way to each path before the path itself, each object once. */
function pathsFromTheRoot(targets: readonly Target[]): readonly string[] {
  const ordered = new Set<string>();
  for (const { path } of targets) {
    if (path === undefined) continue;
    const chain = [path];
    for (let at = path; win32Path.dirname(at) !== at; at = win32Path.dirname(at)) {
      chain.push(win32Path.dirname(at));
    }
    for (const entry of chain.reverse()) ordered.add(entry);
  }
  return [...ordered];
}

interface PathFacts {
  readonly attributes: number;
  readonly descriptor: Uint8Array;
}

/** One object's lines: its descriptor text in parts, then its attributes; or `E` for neither. */
function parsePathFacts(
  lines: readonly string[],
  index: number,
  userSid: string,
): PathFacts | undefined {
  const last = lines.at(-1);
  if (last === `E|${String(index)}` && lines.length === 1) return undefined;
  const attributes = new RegExp(`^F\\|${String(index)}\\|(\\d{1,10})$`, "u").exec(last ?? "")?.[1];
  const prefix = `S|${String(index)}|`;
  const parts = lines.slice(0, -1);
  if (attributes === undefined || !parts.every((part) => part.startsWith(prefix))) {
    throw new Error(OWNER_PRIVATE_OUTPUT_INVALID);
  }
  const sddl = parts.map((part) => part.slice(prefix.length)).join("");
  const descriptor = windowsDescriptorFromSddl(sddl, userSid);
  return descriptor === undefined
    ? undefined
    : { attributes: Number(unsignedField(attributes)), descriptor };
}

function parseObjects(
  stdout: string,
  count: number,
  userSid: string,
): readonly (PathFacts | undefined)[] {
  const objects: (PathFacts | undefined)[] = [];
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

/** A real folder in which nobody else may replace, rename or remove an entry, itself included. */
function keepsItsEntries(
  facts: PathFacts | undefined,
  principal: WindowsDescriptorPrincipal,
): boolean {
  if (facts === undefined) return false;
  const kind = facts.attributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT);
  return (
    kind === FILE_ATTRIBUTE_DIRECTORY &&
    evaluateWindowsDirectorySecurityDescriptor(facts.descriptor, principal, "directory-ancestor")
      .kind === "owner-private"
  );
}

/** The folders that keep their entries and are themselves below such folders only. */
function trustedFolders(
  ordered: readonly string[],
  facts: ReadonlyMap<string, PathFacts | undefined>,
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
  read: PathFacts | undefined,
  before: WindowsPathIdentity | undefined,
  after: WindowsPathIdentity | undefined,
): WindowsObjectFacts | undefined {
  if (read === undefined || before === undefined || after === undefined) return undefined;
  if (before.dev !== after.dev || before.ino !== after.ino) return undefined;
  return {
    ...read,
    volumeSerial: after.dev,
    fileIndex: after.ino,
    // The larger number: a second name that existed at either moment counts.
    links: Number(before.nlink > after.nlink ? before.nlink : after.nlink),
  };
}

/**
 * One inspection. From the moment a folder was judged to keep its entries, no other account can make a
 * path through it name another object, unless the object's own permissions allow that, and then its
 * verdict refuses it anyway. That is why Node may read the identity by path, and why the order from the
 * root down matters. Reading it before AND after closes the one gap left: the person's own program
 * saving the file anew meanwhile.
 */
export function inspectByPath(
  paths: readonly string[],
  reader: WindowsPathReader,
  maxLineBytes: number,
): PathInspection {
  let targets: readonly Target[] = [];
  let ordered: readonly string[] = [];

  const conclude = (stdout: string, userSid: string): WindowsOwnerPrivateInspection => {
    // The token's default owner is not readable here. Assuming the user is the stricter answer: an
    // object owned by Administrators is then refused for an elevated process too.
    const principal = { userSid, tokenOwnerSid: userSid };
    const objects = parseObjects(stdout, ordered.length, userSid);
    const read = new Map(ordered.map((path, index) => [path, objects[index]]));
    const trusted = trustedFolders(ordered, read, principal);
    const files = targets.map(({ path, before }): WindowsOwnerPrivateFacts => {
      if (path === undefined) return { kind: "unavailable" };
      const facts = objectFacts(read.get(path), before, reader.identity(path));
      if (facts === undefined) return { kind: "unavailable" };
      const parent = win32Path.dirname(path);
      return parent === path || trusted.has(parent)
        ? { kind: "facts", ...facts }
        : { kind: "untrusted-folder", facts };
    });
    return { principal, files };
  };

  return {
    program: (): ConstrainedPowerShellProgram => {
      targets = paths.map((path) => locate(path, reader));
      ordered = pathsFromTheRoot(targets);
      return {
        preparation: PREPARATION,
        source: SOURCE,
        input: ordered.map(constrainedInputLine).join(""),
        maxOutputBytes: maxLineBytes * (ordered.length + 1),
      };
    },
    conclude,
  };
}
