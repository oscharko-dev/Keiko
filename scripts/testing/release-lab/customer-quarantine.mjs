// Protection software that takes a program away the moment it appears (#4931): Keiko copies its process
// supervisor into a new folder of the account's profile for every start, and each copy is gone before
// Keiko can start it. Runs beside the case as a program of its own, so nothing the lab does holds it
// up, and notes each copy it took. It touches no other folder: the installed package is there as well.
//
//   node customer-quarantine.mjs FOLDER NOTES
import { spawn } from "node:child_process";
import { appendFileSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isMainModule } from "../../lib/is-main-module.mjs";

// As nativeRuntimeProcessBackend.ts names it.
const COPIES = "keiko-native-runtime-";

/** Undefined when the folder is gone again or cannot be read now. */
function tried(action) {
  try {
    return action();
  } catch {
    return undefined;
  }
}

/** Takes every copy that can be taken now; one that is still being written goes the next time. */
export function takeCopies(folder) {
  const own = tried(() => readdirSync(folder))?.filter((name) => name.startsWith(COPIES)) ?? [];
  return own.flatMap((name) => {
    const programs = tried(() => readdirSync(join(folder, name))) ?? [];
    return programs.filter(
      (file) =>
        file.endsWith(".exe") &&
        tried(() => {
          rmSync(join(folder, name, file));
          return true;
        }),
    );
  });
}

/** Watches the folder of the copies, as windowsHelperCopyCustody.ts chooses it. */
export function startQuarantine(notes, folder = userInfo().homedir) {
  const args = [fileURLToPath(import.meta.url), folder, notes];
  const child = spawn(process.execPath, args, { stdio: "ignore", windowsHide: true });
  let alive = true;
  const ended = () => {
    alive = false;
  };
  child.once("error", ended);
  child.once("exit", ended);
  return {
    /** What it did until now, and whether it still watches. */
    facts: () => ({
      alive,
      removed: (tried(() => readFileSync(notes, "utf8")) ?? "").split("\n").filter(Boolean).length,
    }),
    stop: () => child.kill(),
  };
}

/**
 * A failure stays what it is. A success counts only when some copies were taken and Keiko never took
 * its coding runtime for confined; it notes that also for a copy that vanished in that moment, so the
 * answer blames nobody. The supervisor of a project check leaves no such line and is not judged here.
 */
export function quarantinedVerdict(verdict, passed, { alive, removed }, lines) {
  if (verdict !== passed) return verdict;
  if (!alive) return "quarantine-ended-early";
  if (removed === 0) return "nothing-quarantined";
  const ran = lines.some((line) => line.op === "runtime.confinement.spawned");
  return ran ? "quarantine-not-proven" : verdict;
}

if (isMainModule(import.meta.url)) {
  const [folder, notes] = process.argv.slice(2);
  for (;;) {
    const taken = takeCopies(folder);
    if (taken.length > 0) appendFileSync(notes, taken.map((name) => `${name}\n`).join(""));
    await sleep(1);
  }
}
