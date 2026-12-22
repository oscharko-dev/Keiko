// Protection software that takes a program away the moment it appears (#4931): every copy that Keiko
// makes of one of its own programs in the temporary folder is gone before Keiko can start it. Runs
// beside the case as a program of its own, so nothing the lab does holds it up, and notes each copy it
// took like a start that another program answered.
//
//   node customer-quarantine.mjs FOLDER NOTES
import { appendFileSync, readdirSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import process from "node:process";
import { setTimeout as sleep } from "node:timers/promises";
import { isMainModule } from "../../lib/is-main-module.mjs";

const COPIES = /^keiko-.*[\\/][^\\/]+\.exe$/iu;

function programsBelow(folder) {
  const own = readdirSync(folder).filter((name) => name.startsWith("keiko-"));
  return own.flatMap((name) => {
    try {
      return readdirSync(join(folder, name), { recursive: true }).map((file) => join(name, file));
    } catch {
      return []; // Keiko removed the folder in between, or it is a file.
    }
  });
}

/** Takes every copy that can be taken now; one that is still being written goes the next time. */
export function takeCopies(folder) {
  return programsBelow(folder)
    .filter((file) => COPIES.test(file))
    .filter((file) => {
      try {
        rmSync(join(folder, file));
        return true;
      } catch {
        return false;
      }
    })
    .map((file) => basename(file));
}

if (isMainModule(import.meta.url)) {
  const [folder, notes] = process.argv.slice(2);
  for (;;) {
    for (const program of takeCopies(folder)) {
      appendFileSync(notes, `${new Date().toISOString()} started ${program}\n`);
    }
    await sleep(1);
  }
}
