// Another program that keeps creating and removing files beside the ones Keiko reads, as an editor,
// a watcher or a synchronized folder does. It is a process of its own and never touches a file of
// the project; the project ignores its files, so Git does not see them.
import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { clearInterval, setInterval } from "node:timers";
import { fileURLToPath } from "node:url";

const SUFFIX = ".keiko-lab-neighbour";
const PAUSE_MS = 15;

function ignoreNeighbour(repository) {
  const info = join(repository, ".git", "info");
  mkdirSync(info, { recursive: true });
  appendFileSync(join(info, "exclude"), `\n*${SUFFIX}\n`);
}

/** Starts the neighbour; `end` stops it and tells how many files it made beside the project's. */
export function startBusyFolder(repository, folders) {
  ignoreNeighbour(repository);
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), ...folders], {
    stdio: ["pipe", "pipe", "inherit"],
    windowsHide: true,
  });
  let told = "";
  child.stdout.setEncoding("utf8").on("data", (text) => (told += text));
  child.stdin.on("error", () => undefined);
  const ended = new Promise((resolve) => {
    child.once("error", () => resolve(0));
    child.once("close", () => resolve(Number(told) || 0));
  });
  return {
    end: () => {
      child.stdin.end();
      return ended;
    },
  };
}

function runNeighbour(folders) {
  const files = folders.map((folder) => join(folder, `file${SUFFIX}`));
  let made = 0;
  const timer = setInterval(() => {
    const file = files[(made >> 1) % files.length];
    if (made % 2 === 0) writeFileSync(file, "");
    else rmSync(file, { force: true });
    made += 1;
  }, PAUSE_MS);
  process.stdin.resume().once("end", () => {
    clearInterval(timer);
    for (const file of files) rmSync(file, { force: true });
    process.stdout.write(String(Math.ceil(made / 2)));
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) runNeighbour(process.argv.slice(2));
