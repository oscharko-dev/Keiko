// Another program that keeps creating and removing files beside the ones Keiko reads, as an editor,
// a watcher or a synchronized folder does. It is a process of its own and never touches a file of
// the project; the project ignores its files, so Git does not see them.
import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { clearInterval, setInterval } from "node:timers";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(import.meta.url);
const SUFFIX = ".keiko-lab-neighbour";
// The strong case: more than thirty changes a second in each folder.
export const BUSY_PAUSE_MS = 15;
const CLEANING_PAUSE_MS = 15;

function ignoreNeighbour(repository) {
  const info = join(repository, ".git", "info");
  mkdirSync(info, { recursive: true });
  appendFileSync(join(info, "exclude"), `\n*${SUFFIX}\n`);
}

/** Starts the neighbour; `end` stops it and tells how many files it made beside the project's. */
export function startBusyFolder(repository, folders, pauseMs = BUSY_PAUSE_MS) {
  ignoreNeighbour(repository);
  const child = spawn(process.execPath, [SCRIPT, String(pauseMs), ...folders], {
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

/** Windows refuses a file for a moment while somebody else reads it; the next turn tries again. */
function attempt(change) {
  try {
    change();
    return true;
  } catch (error) {
    if (["EBUSY", "EPERM", "EACCES"].includes(error.code)) return false;
    throw error;
  }
}

function runNeighbour([pauseMs, ...folders]) {
  const files = folders.map((folder) => join(folder, `file${SUFFIX}`));
  let turn = 0;
  let made = 0;
  const timer = setInterval(() => {
    const file = files[(turn >> 1) % files.length];
    if (turn % 2 === 0) made += attempt(() => writeFileSync(file, "")) ? 1 : 0;
    else attempt(() => rmSync(file, { force: true }));
    turn += 1;
  }, Number(pauseMs));
  process.stdin.resume().once("end", () => {
    clearInterval(timer);
    process.stdout.write(String(made));
    let left = files;
    let tries = 200;
    const cleaning = setInterval(() => {
      left = left.filter((file) => !attempt(() => rmSync(file, { force: true })));
      tries -= 1;
      if (left.length === 0 || tries === 0) clearInterval(cleaning);
    }, CLEANING_PAUSE_MS);
  });
}

if (process.argv[1] === SCRIPT) runNeighbour(process.argv.slice(2));
