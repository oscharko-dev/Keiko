import type { CodingSafeActivityTool } from "@oscharko-dev/keiko-contracts";

// What a tool row is about, read from the arguments the model passed (`presentation.input`, the
// call's own JSON text). A professional reader scans "Read  src/a.ts", "Search  formatDuration\(",
// not a column of bare "Read file" rows. The text is untrusted model output: it is shown as text,
// never parsed for anything but the one named string argument, and never logged.

/** The native file-change tools: their result is the diff they made, and they never fold away. */
const FILE_CHANGE_TOOLS: ReadonlySet<string> = new Set(["edit", "write", "patch"]);

/** The one argument that names a native call's subject, in the order a tool may carry them. */
const SUBJECT_ARGUMENTS: Readonly<Record<string, readonly string[]>> = {
  read: ["filePath", "path"],
  edit: ["filePath", "path"],
  write: ["filePath", "path"],
  patch: ["filePath", "path"],
  list: ["path"],
  glob: ["pattern"],
  grep: ["pattern"],
  webfetch: ["url"],
  websearch: ["query"],
  skill: ["name"],
  keiko_verification: ["verifierId"],
};

const CHANGESET_EDIT_TOOL = "keiko_changeset_edit";

/** One valid JSON string on one line. */
const JSON_STRING = String.raw`"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"`;

/** A `file` argument of a Keiko edit, on its own line at any depth. */
const CHANGESET_FILE = new RegExp(`^ +"file": (${JSON_STRING}),?$`, "gmu");

/** A unified diff's hunk header, at the start of a line. */
const HUNK_HEADER = /^@@ -\d/mu;

/** Path segments an absolute path keeps; the rest is the run's own workspace prefix. */
const SHOWN_PATH_SEGMENTS = 3;

export function isFileChangeTool(tool: CodingSafeActivityTool): boolean {
  return FILE_CHANGE_TOOLS.has(tool.tool);
}

/**
 * The files a Keiko edit touches, from the whole call. A cut call may name more files than its
 * visible part, so it names none.
 */
export function changesetFiles(tool: CodingSafeActivityTool): readonly string[] {
  const input = tool.presentation?.input;
  if (tool.tool !== CHANGESET_EDIT_TOOL || input === undefined || input.truncated) return [];
  const files = [...input.text.matchAll(CHANGESET_FILE)].map((match) => jsonString(match[1]) ?? "");
  return [...new Set(files.filter((file) => file !== ""))];
}

/** The call's subject from its arguments, or undefined when it names none Keiko can read. */
export function toolArgumentSubject(tool: CodingSafeActivityTool): string | undefined {
  return toolArgumentLabels(tool)?.summary;
}

interface ArgumentLabels {
  readonly summary: string;
  readonly full: string;
  /** The subject names a file or folder, not a pattern or an address. */
  readonly isPath?: true;
}

/** Preserve the projected path before compacting it for the resting row. */
export function toolArgumentLabels(tool: CodingSafeActivityTool): ArgumentLabels | undefined {
  const files = changesetFiles(tool);
  if (files.length === 1 && files[0] !== undefined)
    return { summary: shortPath(files[0]), full: files[0], isPath: true };
  const text = readableArguments(tool);
  if (text === undefined) return undefined;
  for (const key of subjectKeys(tool.tool)) {
    const value = topLevelString(text, key)?.trim();
    if (value !== undefined && value !== "")
      return isPathKey(key)
        ? { summary: shortPath(value), full: value, isPath: true }
        : { summary: value, full: value };
  }
  return undefined;
}

function subjectKeys(tool: string): readonly string[] {
  return Object.hasOwn(SUBJECT_ARGUMENTS, tool) ? (SUBJECT_ARGUMENTS[tool] ?? []) : [];
}

function isPathKey(key: string): boolean {
  return key === "filePath" || key === "path";
}

// The arguments' text a subject can be read from. Cut arguments (a long edit's `oldString`) lose
// only their last line: every whole line before it is still the model's own.
function readableArguments(tool: CodingSafeActivityTool): string | undefined {
  const input = tool.presentation?.input;
  if (input === undefined) return undefined;
  if (!input.truncated) return input.text;
  const cut = input.text.lastIndexOf("\n");
  return cut === -1 ? undefined : input.text.slice(0, cut);
}

// The server writes the arguments as `JSON.stringify(input, null, 2)`, so a top-level string
// argument is one line `  "key": "value"`. The pattern admits only valid JSON string escapes, so
// the literal it matched always parses; a nested key (deeper indent) never matches.
function topLevelString(text: string, key: string): string | undefined {
  return jsonString(new RegExp(`^  "${key}": (${JSON_STRING}),?$`, "mu").exec(text)?.[1]);
}

function jsonString(literal: string | undefined): string | undefined {
  const value: unknown = literal === undefined ? undefined : JSON.parse(literal);
  return typeof value === "string" ? value : undefined;
}

// An absolute path names the run's workspace before the part a reader needs: it keeps its last
// segments behind an ellipsis. A relative path is already the workspace's own and stays whole.
function shortPath(path: string): string {
  const absolute = path.startsWith("/") || /^[A-Za-z]:[\\/]/u.test(path);
  if (!absolute) return path;
  const segments = path.split(/[\\/]/u).filter((segment) => segment !== "");
  return segments.length <= SHOWN_PATH_SEGMENTS
    ? path
    : `…/${segments.slice(-SHOWN_PATH_SEGMENTS).join("/")}`;
}

/** Lines a file change added and removed, as the server counted them on the whole diff. */
export interface FileChangeStats {
  readonly added: number;
  readonly removed: number;
}

export function fileChangeStats(tool: CodingSafeActivityTool): FileChangeStats | undefined {
  const added = tool.presentation?.addedLineCount;
  const removed = tool.presentation?.removedLineCount;
  return added === undefined || removed === undefined ? undefined : { added, removed };
}

/**
 * A file change's diff when the feed carries all of it: the head only, nothing hidden or cut. A
 * diff with lines between head and tail is shown as text, never as a diff whose counts it could
 * not prove.
 */
export function completeDiffText(tool: CodingSafeActivityTool): string | undefined {
  const output = tool.presentation?.output;
  if (!isFileChangeTool(tool) || output === undefined) return undefined;
  if (output.hiddenLineCount > 0 || output.truncated || output.tail !== "") return undefined;
  return HUNK_HEADER.test(output.head) ? output.head : undefined;
}

export function shortenedFileDiff(tool: CodingSafeActivityTool): boolean {
  const output = tool.presentation?.output;
  return (
    isFileChangeTool(tool) &&
    output !== undefined &&
    (output.hiddenLineCount > 0 || output.truncated) &&
    (fileChangeStats(tool) !== undefined || HUNK_HEADER.test(output.head))
  );
}
