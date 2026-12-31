import { posix } from "node:path";

/** One staged change as `git status` lists it, with what HEAD holds for it. Paths are repository paths. */
export interface GitStagedRow {
  readonly path: string;
  /** The old name of a staged rename; a copy has none, its source is a change of its own. */
  readonly source?: string;
  /** HEAD's mode and object for `source` or else `path`; mode `000000` when HEAD has no such file. */
  readonly headMode: string;
  readonly headId: string;
  /** Giving this back puts a name into the index that is not there now: a deletion or a rename. */
  readonly returns: boolean;
}

export interface GitStagedRows {
  /** The opened folder below the repository's top: empty, or ending in a slash. */
  readonly prefix: string;
  readonly rows: readonly GitStagedRow[];
  /** Listed names without a staged change: edited, unmerged, or only marked with `git add -N`. */
  readonly reserved: readonly string[];
  /**
   * What is legible at the start of a changed name this listing cannot give exactly: one that reads
   * like a credential and was withheld, or one that is not valid UTF-8.
   */
  readonly illegible: readonly string[];
}

export const NO_FILE_MODE = "000000";

const STAGED_ROW = /^([12]) (.)\S (?:\S+) (\d{6}) \d{6} \d{6} ([0-9a-f]+) [0-9a-f]+ (.+)$/su;
const UNMERGED_ROW = /^u (?:\S+ ){9}(.+)$/su;
const ILLEGIBLE = /\[REDACTED\]|\uFFFD/u;

type Listed = Partial<Record<"row", GitStagedRow> & Record<"reserved" | "illegible", string>>;

/** Reads `git status --porcelain=v2 -z`; `undefined` when a record is not one Git writes. */
export function parseGitStagedRows(output: string, prefix: string): GitStagedRows | undefined {
  const records = output.split("\0");
  if (records.pop() !== "") return undefined;
  const listed: Listed[] = [];
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index] ?? "";
    // A rename or copy on either side is followed by one record with its old name.
    const source = record.startsWith("2 ") ? records[(index += 1)] : undefined;
    const entry = listedChange(record, source);
    if (entry === undefined) return undefined;
    listed.push(entry);
  }
  return {
    prefix,
    rows: listed.flatMap(({ row }) => row ?? []),
    reserved: listed.flatMap(({ reserved }) => reserved ?? []),
    illegible: listed.flatMap(({ illegible }) => illegible ?? []),
  };
}

function listedChange(record: string, source: string | undefined): Listed | undefined {
  if (record.startsWith("u ")) return unmergedChange(UNMERGED_ROW.exec(record)?.[1]);
  if (!/^[12] /u.test(record)) return {};
  const match = STAGED_ROW.exec(record);
  return match === null ? undefined : trackedChange(match, source);
}

function trackedChange(match: RegExpExecArray, source: string | undefined): Listed {
  const field = (index: number): string => match[index] ?? "";
  const [staged, headMode, headId, name] = [field(2), field(3), field(4), field(5)];
  // A rename or copy carries its similarity ("R100 ") before the name.
  const path = field(1) === "2" ? name.slice(name.indexOf(" ") + 1) : name;
  const illegible = [path, source ?? ""].find((text) => ILLEGIBLE.test(text));
  if (illegible !== undefined) return { illegible: legibleStart(illegible) };
  if (staged === ".") return { reserved: path };
  return { row: stagedRow(staged, { path, headMode, headId }, source) };
}

function stagedRow(
  staged: string,
  row: Omit<GitStagedRow, "returns">,
  source: string | undefined,
): GitStagedRow {
  if (staged === "R" && source !== undefined) return { ...row, source, returns: true };
  if (staged === "C") return { ...row, headMode: NO_FILE_MODE, returns: false };
  return { ...row, returns: staged === "D" };
}

function unmergedChange(path: string | undefined): Listed | undefined {
  if (path === undefined) return undefined;
  return ILLEGIBLE.test(path) ? { illegible: legibleStart(path) } : { reserved: path };
}

function legibleStart(name: string): string {
  return name.slice(0, name.search(ILLEGIBLE));
}

/**
 * The rows a selection of folder-relative files or folders names; `undefined` when it misses one, or
 * names a folder while a changed name is illegible and may belong to it.
 */
export function selectGitStagedRows(
  { prefix, rows, illegible }: GitStagedRows,
  pathspecs: readonly string[],
): readonly GitStagedRow[] | undefined {
  const files = new Map(rows.map((row) => [row.path, row]));
  const selected = new Set<GitStagedRow>();
  for (const pathspec of pathspecs) {
    const file = files.get(`${prefix}${pathspec}`);
    const folder = pathspec === "." ? prefix : `${prefix}${pathspec}/`;
    const named = file === undefined ? rows.filter(({ path }) => path.startsWith(folder)) : [file];
    if (named.length === 0 || (file === undefined && illegible.length > 0)) return undefined;
    for (const row of named) selected.add(row);
  }
  return [...selected];
}

/**
 * Git replaces a folder in the index when a file of its name comes back, and the reverse. Such a
 * folder's files are changes of their own: whether giving `selected` back to HEAD would take one that
 * is not selected.
 */
export function takesUnselectedEntry(
  { rows, reserved, illegible }: GitStagedRows,
  selected: readonly GitStagedRow[],
): boolean {
  const chosen = new Set(selected);
  const files = new Set([
    ...rows.filter((row) => !chosen.has(row)).map(({ path }) => path),
    ...reserved,
  ]);
  const folders = new Set([...files].flatMap(parentFolders));
  return selected
    .filter(({ returns }) => returns)
    .map(({ path, source }) => source ?? path)
    .some(
      (path) =>
        folders.has(path) ||
        parentFolders(path).some((name) => files.has(name)) ||
        illegible.some((start) => start.startsWith(`${path}/`) || `${path}/`.startsWith(start)),
    );
}

function parentFolders(path: string): readonly string[] {
  const parts = path.split("/").slice(0, -1);
  return parts.map((_part, index) => parts.slice(0, index + 1).join("/"));
}

/**
 * A folder-relative selection with the old name of every staged rename in it, for a selection that is
 * reviewed path by path; `undefined` when taking it back would also take a change it does not name.
 */
export function wholeGitStagedRenames(
  staged: GitStagedRows,
  pathspecs: readonly string[],
): readonly string[] | undefined {
  const selected = pathspecs.flatMap((pathspec) => selectGitStagedRows(staged, [pathspec]) ?? []);
  if (takesUnselectedEntry(staged, selected)) return undefined;
  const sources = selected.flatMap(({ source }) =>
    source === undefined ? [] : [posix.relative(staged.prefix, source)],
  );
  return [...new Set([...pathspecs, ...sources])];
}
