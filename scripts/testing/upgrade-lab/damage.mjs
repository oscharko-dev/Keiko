// Upgrade lab (#4956): the negative control. After the old version's seed the bench keeps a snapshot
// of its stopped data folder and browser profile; for every kind of check it restores the
// snapshot, plants one damage of that kind and lets the new version verify. A bench that sees the
// damage turns exactly that check red and leaves every other check as it was in the clean scenario,
// apart from the checks that were already lost there.
import { spawnSync } from "node:child_process";
import { cpSync, lstatSync, rmSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { BenchError } from "./session/bench-error.mjs";

/** The kinds of planted damage and the check each one must turn red. */
export const DAMAGE_KINDS = Object.freeze({
  chat: "chat",
  "settings-server": "settings-server",
  "settings-browser": "settings-browser",
  "model-connection": "model-connection",
  repository: "repository",
  "knowledge-pod": "knowledge-pod",
});

export const CASE_OUTCOMES = Object.freeze([
  "red-at-the-right-place",
  "already-lost",
  "not-applicable",
  "wrong",
]);

// A link in the data would let a copy or a removal reach outside the sandbox (a Windows junction is
// copied as a real folder, AGENTS.md §9): the snapshot refuses it.
function refuseLinks(source) {
  if (lstatSync(source).isSymbolicLink())
    throw new BenchError("negative-control", "the sandbox holds a link");
  return true;
}

// A copy on Windows inherits the folder's access list, so Keiko's owner-private files (model
// activations, credentials) would be refused after a restore (OwnerPrivateFileRefused). Every
// entry whose list is protected in the source gets the same list in the copy.
const COPY_PROTECTED_ACLS = `$ErrorActionPreference = 'Stop'
$from = [System.IO.Path]::GetFullPath($env:LAB_ACL_FROM).TrimEnd('\\')
$to = [System.IO.Path]::GetFullPath($env:LAB_ACL_TO).TrimEnd('\\')
foreach ($item in @(Get-Item -LiteralPath $from -Force) + @(Get-ChildItem -LiteralPath $from -Recurse -Force)) {
  $acl = Get-Acl -LiteralPath $item.FullName
  if ($acl.AreAccessRulesProtected) {
    Set-Acl -LiteralPath ($to + $item.FullName.Substring($from.Length)) -AclObject $acl
  }
}`;

export function copyProtectedAcls(
  from,
  to,
  { platform = process.platform, spawn = spawnSync } = {},
) {
  if (platform !== "win32") return;
  const result = spawn(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", COPY_PROTECTED_ACLS],
    {
      env: { ...process.env, LAB_ACL_FROM: from, LAB_ACL_TO: to },
      windowsHide: true,
      encoding: "utf8",
    },
  );
  if (result.status !== 0) {
    // The cause reaches bench-error.log for a person: the spawn error, or PowerShell's last words.
    const said = String(result.stderr ?? "")
      .trim()
      .slice(-2_000);
    throw new BenchError("negative-control", "the snapshot could not keep the access lists", {
      cause: result.error ?? new Error(said === "" ? `exit ${String(result.status)}` : said),
    });
  }
}

function copyTree(from, to, options) {
  try {
    rmSync(to, { recursive: true, force: true });
    cpSync(from, to, { recursive: true, filter: refuseLinks, errorOnExist: true, force: false });
  } catch (error) {
    // A file a process still holds (EBUSY on Windows) gets a named reason, not "internal".
    if (error instanceof BenchError) throw error;
    throw new BenchError("negative-control", "the snapshot could not be copied", { cause: error });
  }
  copyProtectedAcls(from, to, options);
}

/**
 * The parts of a sandbox a version writes: its data folder and the browser profile. The work folder
 * stays in place: Keiko binds a connected repository to its folder's object identity, and a copy is
 * another folder that Keiko rightly no longer treats as connected.
 */
function parts(sandbox) {
  return { data: sandbox.dataDir, profile: sandbox.profileDir };
}

export function takeSnapshot(sandbox, snapshotDir, options) {
  for (const [name, dir] of Object.entries(parts(sandbox)))
    copyTree(dir, join(snapshotDir, name), options);
}

export function restoreSnapshot(sandbox, snapshotDir, options) {
  for (const [name, dir] of Object.entries(parts(sandbox)))
    copyTree(join(snapshotDir, name), dir, options);
}

/** Plants the damage of `kind` with the old version's store layout; refuses a damage that missed. */
export function plantDamage({ kind, adapter, sandbox, seeded }) {
  const damage = adapter.damage[kind];
  if (damage === undefined) throw new BenchError("negative-control", `no damage for ${kind}`);
  let removed;
  try {
    removed = damage({ dataDir: sandbox.dataDir, profileDir: sandbox.profileDir, seeded });
  } catch (error) {
    throw new BenchError("negative-control", `the ${kind} damage could not be planted`, {
      cause: error,
    });
  }
  if (removed < 1)
    throw new BenchError("negative-control", `the ${kind} damage found nothing to remove`);
  return removed;
}

/**
 * What one damage case proved, from the clean scenario's checks and the damaged start's checks.
 * `wrong` means the bench did not see the damage, or saw it in another place: the bench is broken.
 * Another check that was already lost in the clean scenario is not compared: it says nothing about
 * where this damage landed, and its loss is reported by the scenario itself. A case whose own check
 * was already lost proves nothing about its damage, but the other checks are still compared.
 */
export function evaluateCase({ kind, clean, damaged }) {
  const target = DAMAGE_KINDS[kind];
  const before = clean.find((check) => check.id === target)?.status;
  if (before === undefined || before === "not-applicable") return "not-applicable";
  const readDamaged = (id) => damaged.find((check) => check.id === id);
  const own = readDamaged(target);
  if (before !== "lost" && (own?.status !== "lost" || own.part === "unreadable")) return "wrong";
  const others = clean.filter((check) => check.id !== target && check.status !== "lost");
  if (!others.every((check) => readDamaged(check.id)?.status === check.status)) return "wrong";
  return before === "lost" ? "already-lost" : "red-at-the-right-place";
}
