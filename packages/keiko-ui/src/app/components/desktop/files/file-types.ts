// Which type a file is, by its name. The table comes from the design system
// (design-system/file-types.js, scripts/generate-file-types.mjs); this is the product's only reader.

import { FILE_TYPE_ROWS } from "./file-types.generated";

export interface FileType {
  /** The type's drawing in the sprite and its name in the catalog. */
  readonly key: string;
  readonly tone: string;
}

/** Keiko knows the file, not its format. */
const OTHER_FILE_TYPE: FileType = { key: "other", tone: "slate" };

const byName = new Map<string, FileType>();
const byEnding = new Map<string, FileType>();
for (const row of FILE_TYPE_ROWS.trimEnd().split("\n")) {
  const [key = "", tone = "", endings = "", names = ""] = row.split("|");
  const type = { key, tone };
  for (const ending of endings.split(" ")) byEnding.set(ending, type);
  if (names !== "") for (const name of names.split(" ")) byName.set(name, type);
}

// `.env.local` and `Dockerfile.build` are the file they are named after.
function familyOf(name: string): FileType | undefined {
  if (name.startsWith(".env.")) return byName.get(".env");
  return name.startsWith("dockerfile.") ? byName.get("dockerfile") : undefined;
}

/** The type of a file name or path. The whole name wins over the ending. */
export function fileTypeOf(path: string): FileType {
  const name = path
    .slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1)
    .toLowerCase();
  const named = byName.get(name) ?? familyOf(name);
  if (named !== undefined) return named;
  const dot = name.lastIndexOf(".");
  return (dot < 0 ? undefined : byEnding.get(name.slice(dot + 1))) ?? OTHER_FILE_TYPE;
}
