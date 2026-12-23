// What identifies a file on this machine's file system while it replaces another one (#4931): its
// file id and its creation time, through the two orders a program can use, and while another program
// holds the original open. Asked without Keiko; decides no gate case.
import { spawn } from "node:child_process";
import {
  closeSync,
  linkSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { labPowerShell } from "./customer-processes.mjs";

const ORDERS = {
  // The original gets a second name, then one rename replaces it.
  "link-then-replace": ({ target, aside, next }) => [
    ["link", () => linkSync(target, aside)],
    ["replace", () => renameSync(next, target)],
  ],
  // The original moves away, an empty file claims its name, then the new file takes it.
  "vacate-then-claim": ({ target, aside, next }) => [
    ["move-away", () => renameSync(target, aside)],
    ["claim", () => closeSync(openSync(target, "wx"))],
    ["replace", () => renameSync(next, target)],
  ],
};
const HOLDERS = {
  nobody: undefined,
  "sharing-everything": "ReadWrite, Delete",
  "refusing-delete": "ReadWrite",
};

const identity = (path) => {
  const { ino, birthtimeNs } = lstatSync(path, { bigint: true });
  return { ino, birthtimeNs };
};

function compared(before, path) {
  try {
    const after = identity(path);
    return { id: after.ino === before.ino, created: after.birthtimeNs === before.birthtimeNs };
  } catch (error) {
    return error.code ?? "unreadable";
  }
}

function removed(path) {
  try {
    unlinkSync(path);
    return true;
  } catch (error) {
    return error.code ?? "unknown";
  }
}

/** Without 'Stop' a refused open would still print the word that proves the file is held. */
export const holdScript = (file, sharing) =>
  [
    "$ErrorActionPreference = 'Stop'",
    `$f = [IO.File]::Open('${file}', 'Open', 'Read', '${sharing}')`,
    "'held'",
    "[void][Console]::In.ReadLine()",
    "$f.Dispose()",
  ].join("; ");

/** Starts another program and waits for the word that says it does its part. */
export async function otherProgram(script, word, program = labPowerShell()) {
  const child = spawn(program, ["-NoProfile", "-NonInteractive", "-Command", script], {
    stdio: ["pipe", "pipe", "ignore"],
    windowsHide: true,
  });
  let said = "";
  const ended = new Promise((resolve) => child.once("close", resolve));
  const hasSaid = (text) => said.includes(text);
  /** Resolves with whether the word came before the program ended. */
  const says = (text) =>
    new Promise((resolve) => {
      child.stdout.on("data", () => hasSaid(text) && resolve(true));
      void ended.then(() => resolve(hasSaid(text)));
    });
  const ready = await new Promise((resolve) => {
    child.once("error", () => resolve(false));
    child.stdout.setEncoding("latin1").on("data", (text) => {
      said += text;
      if (said.includes(word)) resolve(true);
    });
    void ended.then(() => resolve(false));
  });
  if (!ready) throw new Error("the other program could not open the file");
  // A program that ended on its own has closed its input; whoever asks learns it from the answer.
  child.stdin.on("error", () => undefined);
  return { child, ended, hasSaid, says };
}

/** Another program that has the file open with the given sharing until its input ends. */
export async function holdOpen(file, sharing, program = labPowerShell()) {
  if (sharing === undefined) return { release: async () => true };
  const { child, ended } = await otherProgram(holdScript(file, sharing), "held", program);
  let released;
  const letGo = async () => {
    const held = child.exitCode === null;
    child.stdin.end("\n");
    await ended;
    return held;
  };
  return {
    /** Ends the hold once, and says whether the file was held until then. */
    release: () => (released ??= letGo()),
    ended,
  };
}

/** Looks for a file until `find` opens one as `$f`, says so, and keeps it for a while. */
const watchScript = (find, holdMs) =>
  [
    "$ErrorActionPreference = 'Stop'",
    "$end = [DateTime]::UtcNow.AddSeconds(120)",
    "'watching'",
    `while ([DateTime]::UtcNow -lt $end) { ${find} 'caught'; [Threading.Thread]::Sleep(${String(holdMs)}); $f.Dispose(); exit } }`,
  ].join("; ");

/** Waits for a file whose name matches, and opens it as a scanner may. */
export const catchScript = (folder, pattern, holdMs) =>
  watchScript(
    `foreach ($name in [IO.Directory]::GetFiles('${folder}', '${pattern}')) { try { $f = [IO.File]::Open($name, 'Open', 'Read', 'ReadWrite') } catch { continue };`,
    holdMs,
  );

/** Waits until a file has another size than before; asking for the size does not hold the file. */
export const catchChangedScript = (file, size, holdMs) =>
  watchScript(
    `foreach ($name in '${file}') { try { if ([IO.FileInfo]::new($name).Length -eq ${String(size)}) { continue }; $f = [IO.File]::Open($name, 'Open', 'Read', 'ReadWrite') } catch { continue };`,
    holdMs,
  );

async function catching(script, program) {
  const { child, ended, hasSaid, says } = await otherProgram(script, "watching", program);
  return {
    /** Resolves the moment it has a file open, or with `false` when it never caught one. */
    caught: says("caught"),
    /** Says whether it caught a file, once that file is free again; `atOnce` does not wait for it. */
    release: async (atOnce = false) => {
      if (atOnce || !hasSaid("caught")) child.kill();
      await ended;
      return hasSaid("caught");
    },
  };
}

/** Another program that opens the next file of that name the moment it appears. */
export const catchOpen = (folder, pattern, holdMs, program = labPowerShell()) =>
  catching(catchScript(folder, pattern, holdMs), program);

/** Another program that opens a file the moment somebody else changed it. */
export const catchChanged = (file, size, holdMs, program = labPowerShell()) =>
  catching(catchChangedScript(file, size, holdMs), program);

/** One replacement: which step failed, and what each file kept of its id and creation time. */
export async function replacementFacts(folder, order, sharing) {
  const [target, aside, next] = ["file.txt", "aside.tmp", "next.tmp"].map((name) =>
    join(folder, name),
  );
  writeFileSync(target, "old");
  // Two files made in the same moment could carry one creation time by chance.
  await sleep(100);
  writeFileSync(next, "new");
  const original = identity(target);
  const replacement = identity(next);
  const holder = await holdOpen(target, sharing);
  let failed;
  try {
    for (const [name, step] of ORDERS[order]({ target, aside, next })) {
      try {
        step();
      } catch (error) {
        failed = `${name} ${error.code}`;
        break;
      }
    }
    return {
      ...(failed === undefined ? {} : { failed }),
      content: readFileSync(target, "utf8"),
      newFileKeeps: compared(replacement, failed === undefined ? target : next),
      originalKeeps: compared(original, aside),
      // Whoever set the original aside has to be able to clear that name while it is still held.
      asideRemoved: failed?.startsWith("replace") ? removed(aside) : undefined,
    };
  } finally {
    await holder.release();
  }
}

export async function fileIdentityFacts() {
  const facts = {};
  for (const order of Object.keys(ORDERS)) {
    for (const [holder, sharing] of Object.entries(HOLDERS)) {
      const folder = mkdtempSync(join(homedir(), "keiko-lab-identity-"));
      try {
        facts[`${order}, held by ${holder}`] = await replacementFacts(folder, order, sharing);
      } catch (error) {
        facts[`${order}, held by ${holder}`] = { notMeasured: error.message };
      } finally {
        rmSync(folder, { recursive: true, force: true });
      }
    }
  }
  return facts;
}
