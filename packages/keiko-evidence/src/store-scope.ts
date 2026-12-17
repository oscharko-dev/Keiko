import { readdirSync } from "node:fs";
import { sortedStrings } from "@oscharko-dev/keiko-contracts/runtime/stable-order";
import type { WorkspaceFs } from "@oscharko-dev/keiko-workspace";
import { fsyncDirectoryContaining } from "./durable-write.js";
import { EvidenceReadError, EvidenceWriteError } from "./errors.js";
import { existingOwnedDirectory, ownedChildPath, prepareOwnedDirectory } from "./fs-safety.js";
import { assertValidRunId } from "./runid.js";

const SCOPE_LABEL = "evidence scope";

/** Every component is a validated direct child of the previously verified directory. */
export function resolveEvidenceScope(
  realRoot: string | undefined,
  parts: readonly string[],
  fs: WorkspaceFs,
  create: boolean,
): string | undefined {
  for (const part of parts) assertValidRunId(part);
  let parent = realRoot;
  for (const part of parts) {
    if (parent === undefined) return undefined;
    const target = ownedChildPath(parent, part);
    const options = { parentReal: parent };
    parent = create
      ? prepareOwnedDirectory(target, fs, SCOPE_LABEL, options)
      : existingOwnedDirectory(target, fs, SCOPE_LABEL, options);
    if (create) syncEvidenceScopeParent(target);
  }
  return parent;
}

/** Only real direct child directories are candidates for an evidence scope. */
export function listEvidenceScopeDirectories(
  realRoot: string | undefined,
  fs: WorkspaceFs,
): readonly string[] {
  if (realRoot === undefined) return [];
  try {
    return sortedStrings(
      readdirSync(realRoot, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .filter(
          ({ name }) =>
            existingOwnedDirectory(ownedChildPath(realRoot, name), fs, SCOPE_LABEL, {
              parentReal: realRoot,
            }) !== undefined,
        )
        .map(({ name }) => name),
    );
  } catch {
    throw new EvidenceReadError("cannot list evidence scopes");
  }
}

function syncEvidenceScopeParent(target: string): void {
  try {
    fsyncDirectoryContaining(target);
  } catch {
    throw new EvidenceWriteError("cannot sync evidence scope parent");
  }
}

/** Recheck the accepted canonical directory on each manifest operation. */
export function workspaceFsForScope(fs: WorkspaceFs, root: string): WorkspaceFs {
  return {
    ...fs,
    realPath: (target): string => {
      const actual = fs.realPath(target);
      if (target === root && actual !== root) {
        throw new EvidenceReadError("evidence scope was redirected");
      }
      return actual;
    },
  };
}
