import { isAbsolute, posix, relative, resolve, sep } from "node:path";

import { nativeEditFacts, type OpenCodeNativeEditChange } from "./opencodeNativeEditReview.js";
import { physicalOrAncestor } from "./opencodeNativePaths.js";
import type { OpenCodeNativePolicyRequest } from "./opencodeNativePolicy.js";

/**
 * A session can move into another directory of the workspace, and OpenCode names a file relative to
 * the directory of the session that asks. The policy, the card and the comparison with the disk all
 * read a relative name from the workspace root, so the names of a moved session are rewritten once,
 * before anything judges, shows or compares them. A name that leaves the workspace stays outside.
 */
const FILE_ACTIONS: ReadonlySet<string> = new Set(["edit", "write", "patch", "read", "list"]);
const SEARCH_ACTIONS: ReadonlySet<string> = new Set(["glob", "grep"]);

export function withWorkspaceNames(
  request: OpenCodeNativePolicyRequest,
  workspaceRoot: string,
): OpenCodeNativePolicyRequest {
  const { directory, permission } = request;
  const names = FILE_ACTIONS.has(permission);
  if (directory === undefined || (!names && !SEARCH_ACTIONS.has(permission))) return request;
  const rename = workspaceNames(directory, workspaceRoot);
  if (rename === undefined) return request;
  if (!names) return { ...request, searchPath: rename(request.searchPath ?? ".") };
  const { resources, changes, base } = request;
  return {
    ...request,
    resources: resources.map(rename),
    ...(changes === undefined ? {} : { changes: changes.map((one) => renamedChange(one, rename)) }),
    ...(base === undefined
      ? {}
      : { base: base.map(({ file, digest }) => ({ file: rename(file), digest })) }),
  };
}

/** The old name is read from the header while both still name the file as the producer does. */
function renamedChange(
  change: OpenCodeNativeEditChange,
  rename: (name: string) => string,
): OpenCodeNativeEditChange {
  const { previous } = nativeEditFacts(change);
  return { ...change, file: rename(change.file), previous: rename(previous ?? change.file) };
}

/** `undefined` when the session works in the workspace root, where every name already fits. */
function workspaceNames(
  directory: string,
  workspaceRoot: string,
): ((name: string) => string) | undefined {
  const inside = relative(physicalOrGiven(workspaceRoot), physicalOrGiven(directory));
  if (inside === "") return undefined;
  const leaves = inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside);
  return (name) => {
    if (name === "" || isAbsolute(name)) return name;
    return leaves ? resolve(directory, name) : posix.join(slashes(inside), slashes(name));
  };
}

function slashes(path: string): string {
  return path.split(sep).join("/");
}

/**
 * A directory the filesystem cannot answer for keeps its name: the policy resolves the files below
 * it again and refuses them as `path-unresolvable` on its own decision line.
 */
function physicalOrGiven(path: string): string {
  try {
    return physicalOrAncestor(resolve(path)) ?? resolve(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === undefined) throw error;
    return resolve(path);
  }
}
