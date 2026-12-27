// What the host fetches before a test step (#4931) share: the outcome shape and the publication of
// the fetched packages into the project's run folder.

import { cpSync, lstatSync, realpathSync, rmSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import type { VerificationDependencySummary } from "@oscharko-dev/keiko-contracts/runtime/verification";
import type { DependencyBootstrapOutcome } from "./dependencies.js";

export function fetchOutcome(
  state: VerificationDependencySummary["state"],
  exitCode: number | null,
  durationMs: number,
  detail?: string,
): DependencyBootstrapOutcome {
  return {
    summary: {
      state,
      lockfile: "absent",
      exitCode,
      durationMs,
      ...(detail === undefined ? {} : { detail }),
    },
  };
}

// The run folder is Keiko's: a link there is removed as a link, a folder that resolves elsewhere
// refuses, and what a former run or the project left is never kept beside the fetched packages.
export function publishRunFolder(fetched: string, root: string, name: string): boolean {
  const target = join(root, name);
  const existing = lstatSync(target, { throwIfNoEntry: false });
  if (existing?.isSymbolicLink() === true) unlinkSync(target);
  else if (existing !== undefined) {
    const expected = join(realpathSync.native(root), name);
    if (realpathSync.native(target) !== expected) return false;
    rmSync(target, { recursive: true, force: true });
  }
  cpSync(fetched, target, { recursive: true });
  return true;
}
