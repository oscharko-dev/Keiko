import { mkdirSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import {
  assertSafeArtifactAncestors,
  assertSqliteStatePath,
  chmodIfPresent,
} from "@oscharko-dev/keiko-security/fs-hardening";
import { cliTargetIdentitySha256, resolveCliControlStateDir } from "./cli-control-state.js";
import { resolveWithExistingAncestor } from "./launcher-paths.js";

function lifecycleGuardPath(stateDir: string, home?: string): string {
  const absolute = resolve(stateDir);
  assertSafeArtifactAncestors(join(dirname(absolute), "ui.pid"), "manifest");
  const parent = resolveWithExistingAncestor(dirname(absolute));
  const canonical = join(parent, basename(absolute));
  const identity =
    process.platform === "darwin" || process.platform === "win32"
      ? canonical.toLowerCase()
      : canonical;
  return join(
    resolveCliControlStateDir(process.platform, home),
    `.keiko-lifecycle-${cliTargetIdentitySha256(identity)}`,
    ".keiko",
    "guards",
    "ui.pid",
  );
}

// A folder that may not be looked at is a failure, never "no state": existsSync hides that.
function isAbsent(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false }) === undefined;
}

/** Serializes existing lifecycle tracking; the persistent PID record fences uncertain starts. */
export async function withUiLifecycleGuard<T>(
  stateDir: string,
  create: boolean,
  operation: () => Promise<T>,
  home?: string,
): Promise<
  | { readonly kind: "absent" }
  | { readonly kind: "busy" }
  | { readonly kind: "complete"; readonly value: T }
> {
  if (!create && isAbsent(stateDir)) return { kind: "absent" };
  // The stable inode must survive full state removal and fence another start until it finishes.
  const path = lifecycleGuardPath(stateDir, home);
  assertSqliteStatePath(path);
  const { acquireSqliteFileGuard } = await import("@oscharko-dev/keiko-security/sqlite-file-guard");
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  assertSqliteStatePath(path);
  const guard = acquireSqliteFileGuard(path, (): void => {
    chmodIfPresent(path, 0o600);
  });
  if (guard === undefined) return { kind: "busy" };
  try {
    // An uninstall can finish between the initial check and guard acquisition.
    if (!create && isAbsent(stateDir)) return { kind: "absent" };
    return { kind: "complete", value: await operation() };
  } finally {
    guard.close();
  }
}
