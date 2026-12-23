// Whether `taskkill /T` ends a program only because it carries a reused parent number (#4931).
// Windows keeps the number of an ended parent in its child and gives that number to a new process.
// The older program is no child of the new one. Asked without Keiko, on a machine nobody works on,
// and only with programs this script started. Decides no gate case.
import { execFileSync, spawn } from "node:child_process";
import { release } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { setTimeout as sleep } from "node:timers/promises";
import { isMainModule } from "../../lib/is-main-module.mjs";
import { parseProcess } from "./customer-processes.mjs";

const SYSTEM = join(process.env.SystemRoot ?? "C:\\Windows", "System32");
const PING = join(SYSTEM, "PING.EXE");
// Longer than any job, so that none of them ends by itself.
const WAITS = ["-n", "9000", "127.0.0.1"];
export const ORPHANS = 300;
const STARTS = 6_000;
const WANTED = 5;
const LISTING =
  'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $($_.CreationDate.Ticks) $($_.Name)" }';

const start = (program, args) =>
  spawn(program, args, { stdio: "ignore", detached: true, windowsHide: true });

/** One reading that is there or throws; a reading without its reader is none. */
export function processTable() {
  const shell = join(SYSTEM, "WindowsPowerShell", "v1.0", "powershell.exe");
  const args = ["-NoProfile", "-NonInteractive", "-Command", LISTING];
  const text = execFileSync(shell, args, {
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: 2 ** 24,
    timeout: 120_000,
  });
  const table = text.split(/\r?\n/u).flatMap((line) => parseProcess(line) ?? []);
  if (!table.some(({ pid }) => pid === process.pid))
    throw new Error("the process table is no whole one");
  return table;
}

const ended = (child) => new Promise((resolve) => child.once("exit", resolve));
const isPing = ({ name }) => name.toUpperCase() === "PING.EXE";

/** Programs that go on after the parent that started them has ended, by that parent's number. */
export async function startOrphans(count = ORPHANS) {
  const parents = Array.from({ length: count }, () =>
    start(join(SYSTEM, "cmd.exe"), ["/d", "/c", "start", "/b", PING, ...WAITS]),
  );
  await Promise.all(parents.map(ended));
  const numbers = new Set(parents.map(({ pid }) => pid));
  const orphans = processTable().filter((entry) => isPing(entry) && numbers.has(entry.parent));
  return new Map(orphans.map((orphan) => [orphan.parent, orphan]));
}

/** Starts programs until Windows gave some of them the number of an ended parent. */
async function reuseNumbers(orphans) {
  const holders = [];
  let starts = 0;
  while (starts < STARTS && holders.length < WANTED) {
    const child = start(PING, WAITS);
    starts += 1;
    if (orphans.has(child.pid)) holders.push(child);
    else {
      const gone = ended(child);
      child.kill();
      await gone;
    }
  }
  return { holders, starts };
}

/** Ends the older programs, each by its number and its start time. */
export function endOrphans(orphans, table) {
  for (const orphan of orphans.values()) {
    if (!alive(table, orphan)) continue;
    try {
      process.kill(orphan.pid);
    } catch (error) {
      // It ended since the reading.
      if (error.code !== "ESRCH") throw error;
    }
  }
}

function endTree(pid) {
  try {
    execFileSync(join(SYSTEM, "taskkill.exe"), ["/PID", String(pid), "/T", "/F"], {
      stdio: "pipe",
    });
    return 0;
  } catch (error) {
    return error.status;
  }
}

/** The same program and not another one that got its number. */
export const alive = (table, { pid, created }) =>
  table.some((entry) => entry.pid === pid && entry.created === created);

/** Whether everything below a program is this script's own, so that it may end the tree. */
export const isOwnTree = (table, pid, orphan) =>
  table.every((entry) => entry.parent !== pid || alive([orphan], entry));

/** What became of the older program and of the one that got its parent's number. */
export function describeEnd(before, after, holderPid, orphan) {
  const holder = before.find(({ pid }) => pid === holderPid);
  if (holder === undefined || !alive(before, orphan)) return { measured: false };
  const isOlder = orphan.parent === holderPid && BigInt(orphan.created) < BigInt(holder.created);
  const holderEnded = !alive(after, holder);
  return {
    // A command that ended nothing says nothing about the older program.
    measured: isOlder && holderEnded,
    holderEnded,
    olderSurvived: alive(after, orphan),
  };
}

/** The control: a real child has to end with its parent, or the command ended no tree at all. */
async function realChildEnds() {
  const parent = start(join(SYSTEM, "cmd.exe"), ["/d", "/c", PING, ...WAITS]);
  await sleep(3_000);
  const child = processTable().find((entry) => isPing(entry) && entry.parent === parent.pid);
  if (child === undefined) return "no-child";
  endTree(parent.pid);
  await sleep(2_000);
  return alive(processTable(), child) ? "survived" : "ended";
}

async function main() {
  const orphans = await startOrphans();
  const { holders, starts } = await reuseNumbers(orphans);
  const before = processTable();
  const own = holders.filter(({ pid }) => isOwnTree(before, pid, orphans.get(pid)));
  const codes = own.map(({ pid }) => endTree(pid));
  await sleep(2_000);
  const after = processTable();
  const ends = own.map(({ pid }) => describeEnd(before, after, pid, orphans.get(pid)));
  const facts = {
    windows: release(),
    orphans: orphans.size,
    starts,
    reused: holders.length,
    codes,
    ends,
  };
  const realChild = await realChildEnds();
  process.stdout.write(`${JSON.stringify({ ...facts, realChild })}\n`);
  endOrphans(orphans, after);
  // Also one whose tree was not ended; a program that still runs would keep this script open.
  for (const holder of holders) holder.kill();
  if (realChild !== "ended") throw new Error(`the control failed: the real child ${realChild}`);
  if (!ends.some(({ measured }) => measured)) throw new Error("no number was used again");
}

if (isMainModule(import.meta.url)) await main();
