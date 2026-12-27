import { lstatSync, mkdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import {
  assertSafeArtifactAncestors,
  assertSqliteStatePath,
  chmodIfPresent,
  SafeArtifactFileError,
} from "@oscharko-dev/keiko-security/fs-hardening";
import {
  cliControlStateConflictsWithTarget,
  cliTargetIdentitySha256,
  resolveCliControlStateDir,
} from "./cli-control-state.js";
import {
  assertRealpathContained,
  assertShortcutDataContained,
  firstLinkOn,
  isNativePathWithin,
  isSpelledWithin,
  linkedShortcutProjectError,
  linksStayWithin,
  resolveWithExistingAncestor,
} from "./launcher-paths.js";
import { LauncherError } from "./launcher-platforms.js";

interface LifecycleStateIdentity {
  readonly path: string;
  readonly unresolvedLink: boolean;
}

function assertGuardStateAncestors(parent: string, projectDir: string | undefined): void {
  try {
    assertSafeArtifactAncestors(join(parent, "ui.pid"), "manifest");
  } catch (error) {
    if (
      projectDir !== undefined &&
      error instanceof SafeArtifactFileError &&
      error.kind === "unsafe-ancestor"
    ) {
      const link = firstLinkOn(projectDir);
      if (link !== undefined && isNativePathWithin(link, parent))
        throw linkedShortcutProjectError();
    }
    throw error;
  }
}

function lifecycleStateIdentity(
  stateDir: string,
  home: string,
  projectDir: string | undefined,
): LifecycleStateIdentity {
  const absolute = resolve(stateDir);
  const stateParent = dirname(absolute);
  assertGuardStateAncestors(stateParent, projectDir);
  const parent = resolveWithExistingAncestor(stateParent);
  const target = join(parent, basename(absolute));
  if (lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink() !== true) {
    return { path: target, unresolvedLink: false };
  }
  const localHome = resolveWithExistingAncestor(home);
  // A workspace's default state may be on an external local volume.
  const allowed = [parent, localHome].find(
    (base) => isSpelledWithin(base, target) && linksStayWithin(base, target),
  );
  // Repair and uninstall can report a refused link without inspecting any of its contents.
  if (allowed === undefined) return { path: target, unresolvedLink: true };
  assertRealpathContained(allowed, target);
  return { path: resolveWithExistingAncestor(target), unresolvedLink: false };
}

export interface UiLifecycleGuardOptions {
  readonly requireResolvedState?: boolean;
  /** The project spelling of a shortcut mutation, used only to explain an existing refusal. */
  readonly launcherProjectDir?: string | undefined;
  /** Undefined for a normal lifecycle command, null for a shortcut with default UI data. */
  readonly shortcutUiDataDir?: string | null | undefined;
}

function lifecycleGuardPath(
  stateDir: string,
  home: string,
  options?: UiLifecycleGuardOptions,
): string {
  const { path: canonical, unresolvedLink } = lifecycleStateIdentity(
    stateDir,
    home,
    options?.launcherProjectDir,
  );
  if (options?.requireResolvedState === true && unresolvedLink) {
    throw new LauncherError(
      "STATE_DIR_LINK_UNVERIFIED",
      "keiko: the linked state folder could not be verified. Select its real folder and try again.",
    );
  }
  const identity =
    process.platform === "darwin" || process.platform === "win32"
      ? canonical.toLowerCase()
      : canonical;
  return join(
    resolveCliControlStateDir(process.platform, home),
    `.keiko-lifecycle-${cliTargetIdentitySha256(identity)}${unresolvedLink ? "-unresolved-link" : ""}`,
    ".keiko",
    "guards",
    "ui.pid",
  );
}

function guardOverlapsData(guardDir: string, dataDir: string, home: string): boolean {
  assertShortcutDataContained(home, dataDir);
  return cliControlStateConflictsWithTarget(guardDir, dataDir);
}

function assertGuardOutsideShortcutData(
  path: string,
  stateDir: string,
  uiDataDir: string | null,
  home: string,
): void {
  const guardDir = dirname(path);
  if (
    guardOverlapsData(guardDir, stateDir, home) ||
    (uiDataDir !== null && guardOverlapsData(guardDir, uiDataDir, home))
  ) {
    throw new LauncherError(
      "SHORTCUT_GUARD_OVERLAP",
      "keiko: a shortcut's data folder overlaps Keiko's lifecycle control folder. If a shortcut already exists, remove it with keiko launcher remove. Select a separate data folder in your home and run keiko launcher install.",
    );
  }
}

export function assertShortcutGuardIndependent(
  stateDir: string,
  uiDataDir: string | null,
  home: string,
): void {
  const path = lifecycleGuardPath(stateDir, home, { requireResolvedState: true });
  assertSqliteStatePath(path);
  assertGuardOutsideShortcutData(path, stateDir, uiDataDir, home);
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
  home = homedir(),
  options?: UiLifecycleGuardOptions,
): Promise<
  | { readonly kind: "absent" }
  | { readonly kind: "busy" }
  | { readonly kind: "complete"; readonly value: T }
> {
  if (!create && isAbsent(stateDir)) return { kind: "absent" };
  // The stable inode must survive full state removal and fence another start until it finishes.
  const path = lifecycleGuardPath(stateDir, home, options);
  assertSqliteStatePath(path);
  const { acquireSqliteFileGuard } = await import("@oscharko-dev/keiko-security/sqlite-file-guard");
  if (options?.shortcutUiDataDir !== undefined) {
    assertSqliteStatePath(path);
    assertGuardOutsideShortcutData(path, stateDir, options.shortcutUiDataDir, home);
  }
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  assertSqliteStatePath(path);
  const guard = acquireSqliteFileGuard(path, (): void => {
    chmodIfPresent(path, 0o600);
  });
  if (guard === undefined) return { kind: "busy" };
  try {
    if (lifecycleGuardPath(stateDir, home, options) !== path) {
      throw new LauncherError(
        "STATE_DIR_CHANGED",
        "keiko: the state folder changed while waiting for the lifecycle guard. Check the folder and try again.",
      );
    }
    // An uninstall can finish between the initial check and guard acquisition.
    if (!create && isAbsent(stateDir)) return { kind: "absent" };
    return { kind: "complete", value: await operation() };
  } finally {
    guard.close();
  }
}
