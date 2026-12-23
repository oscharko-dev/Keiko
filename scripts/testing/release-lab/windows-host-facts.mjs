// What Windows itself answers a program under the current policy, asked without Keiko (#4931): the
// error of a refused or damaged executable, and whether Windows PowerShell 5.1 lists all processes
// for a program that asks over a private pipe with a small environment. Decides no gate case.
import { execFile, spawn } from "node:child_process";
import { copyFileSync, lstatSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import { clearTimeout, setTimeout } from "node:timers";
import { isMainModule } from "../../lib/is-main-module.mjs";
import { fileIdentityFacts } from "./windows-file-identity.mjs";

const SYSTEM_ROOT = process.env.SystemRoot ?? "C:\\Windows";
const POWERSHELL = join(SYSTEM_ROOT, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
const SMALL = {
  SystemRoot: SYSTEM_ROOT,
  WINDIR: SYSTEM_ROOT,
  SystemDrive: SYSTEM_ROOT.slice(0, 2),
};
const ANSWER_MS = 60_000;
const REFUSAL_MS = 180_000;
const WATCH_MS = 150_000;

/** The line the Workbench writes to PowerShell; the second form names the module of each command. */
export function processQuery(named) {
  const wmi = named ? "Microsoft.PowerShell.Management\\Get-WmiObject" : "Get-WmiObject";
  const write = named ? "Microsoft.PowerShell.Utility\\Write-Output" : "Write-Output";
  return `${[
    "$ErrorActionPreference = 'Stop'",
    "$global:labSequence = 1 + $global:labSequence",
    `$rows = @(${wmi} -Class Win32_Process -Property ProcessId,ParentProcessId,CreationDate)`,
    '$tag = "$global:labSequence $($rows.Count)"',
    '$lines = foreach ($row in $rows) { "$($row.ProcessId) $($row.ParentProcessId) $($row.CreationDate)" }',
    `${write} ("snapshot $tag|" + ($lines -join "|") + "|done $tag")`,
  ].join("; ")}\n`;
}

/** Counts and shapes of one answer; process ids and times stay out of the log. */
export function describeAnswer(text, readerPid, ownPid) {
  const body = text.replace(/\r\n$/u, "");
  const parts = body.split("|");
  const rows = parts.slice(1, -1);
  const shapes = {};
  for (const row of rows) {
    const shape = row
      .replaceAll(/\d+/gu, (digits) => `9{${digits.length}}`)
      .replace(/^9\{\d+\} 9\{\d+\}/u, "id id");
    shapes[shape] = (shapes[shape] ?? 0) + 1;
  }
  const tag = /^snapshot (\d+) (\d+)$/u.exec(parts[0]);
  return {
    bytes: text.length,
    wrapped: /[\r\n]/u.test(body),
    complete: tag !== null && parts.at(-1) === `done ${tag[1]} ${tag[2]}`,
    counted: Number(tag?.[2] ?? -1) === rows.length,
    rows: rows.length,
    shapes,
    listsItself: rows.some((row) => row.startsWith(`${readerPid} ${ownPid} `)),
    listsParent: rows.some((row) => row.startsWith(`${ownPid} `)),
  };
}

function answered(child, onText) {
  return new Promise((resolve) => {
    let text = "";
    const timer = setTimeout(() => end("no answer in time"), ANSWER_MS);
    const end = (failure) => {
      clearTimeout(timer);
      child.stdout.off("data", read);
      child.off("close", closed);
      resolve(failure === undefined ? onText(text) : { failure, bytes: text.length });
    };
    const read = (chunk) => {
      text += chunk.toString("latin1");
      if (text.endsWith("\n")) end();
    };
    const closed = (code) => end(`ended with ${String(code)}`);
    child.stdout.on("data", read);
    child.once("close", closed);
  });
}

async function askProcesses(named) {
  const child = spawn(
    POWERSHELL,
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-OutputFormat", "Text", "-Command", "-"],
    { cwd: SYSTEM_ROOT, env: SMALL, windowsHide: true, stdio: "pipe" },
  );
  let complaint = "";
  child.stderr.on("data", (chunk) => (complaint += chunk.toString("latin1")));
  child.on("error", () => undefined);
  child.stdin.on("error", () => undefined);
  const answers = [];
  // The reader stays open for a run, so the second question shows what a running one costs.
  for (let question = 0; question < 2; question += 1) {
    const began = performance.now();
    const answer = answered(child, (text) => describeAnswer(text, child.pid, process.pid));
    child.stdin.write(processQuery(named));
    answers.push({ ...(await answer), ms: Math.round(performance.now() - began) });
  }
  child.kill();
  return { answers, complaint: complaint.slice(0, 300) };
}

const closedError = (error) => ({
  code: error.code ?? null,
  errno: error.errno ?? null,
  syscall: String(error.syscall ?? "")
    .split(" ")
    .at(0),
});

/** How Node reports one start: thrown or as an event, with or without a process id. */
export function startAnswer(executable, args = []) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(executable, args, { cwd: SYSTEM_ROOT, env: SMALL, stdio: "pipe" });
    } catch (error) {
      resolve({ way: "thrown", ...closedError(error) });
      return;
    }
    const created = child.pid !== undefined;
    for (const pipe of child.stdio) pipe?.on("error", () => undefined);
    child.once("error", (error) => resolve({ way: "event", created, ...closedError(error) }));
    child.once("exit", (code) => resolve({ way: "started", exit: code }));
    child.stdin?.end();
  });
}

function execFileAnswer(executable) {
  return new Promise((resolve) => {
    try {
      execFile(executable, { cwd: SYSTEM_ROOT, env: SMALL }, (error) => {
        resolve(error === null ? { way: "started" } : { way: "callback", ...closedError(error) });
      });
    } catch (error) {
      resolve({ way: "thrown", ...closedError(error) });
    }
  });
}

/**
 * The unsigned program where the policy refuses it, and in the states a protected machine leaves a
 * file. Those lie beside the allowed program, so the policy cannot give their answer.
 */
async function executableErrors(program) {
  const folder = mkdtempSync(join(homedir(), "keiko-lab-facts-"));
  const refused = join(folder, "refused.exe");
  const watched = join(folder, "watched.exe");
  try {
    copyFileSync(program, refused);
    copyFileSync(program, watched);
    const states = ["missing", "empty", "damaged", "folder", "denied"];
    const facts = { allowed: await startAnswer(program), refused: await startAnswers(refused) };
    facts.refusedAgain = await movedByStarts(watched);
    for (const state of states) {
      facts[state] = await startAnswers(join(dirname(program), "states", `${state}.exe`));
    }
    return facts;
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

const FILE_FACTS = ["ino", "nlink", "size", "mtimeNs", "ctimeNs", "birthtimeNs"];

/**
 * Whether Windows itself changes a program's file when it checks a start: each start of a fresh copy
 * that moved a fact, with the second it came in. The names say what moved, never a value.
 */
export async function movedByStarts(executable, durationMs = WATCH_MS, start = startAnswer) {
  const began = performance.now();
  const moves = [];
  let starts = 0;
  let last = lstatSync(executable, { bigint: true });
  const look = (way) => {
    const now = lstatSync(executable, { bigint: true });
    const moved = FILE_FACTS.filter((name) => last[name] !== now[name]);
    const second = Math.round((performance.now() - began) / 1_000);
    if (moved.length > 0) moves.push({ start: starts, second, way, moved });
    last = now;
  };
  while (starts === 0 || performance.now() - began < durationMs) {
    starts += 1;
    look((await start(executable)).way);
    await new Promise((resolve) => setTimeout(resolve, Math.min(1_000, durationMs)));
    look("between-starts");
  }
  return { starts, moves };
}

async function startAnswers(executable) {
  return { spawn: await startAnswer(executable), execFile: await execFileAnswer(executable) };
}

/** Windows applies a new policy with a delay, so an allowed start is asked again. */
async function refusedShell() {
  const args = ["-NoProfile", "-NonInteractive", "-Command", "exit 0"];
  const deadline = Date.now() + REFUSAL_MS;
  for (;;) {
    const answer = await startAnswer(POWERSHELL, args);
    if (answer.way !== "started") return startAnswers(POWERSHELL);
    if (Date.now() > deadline) throw new Error("the policy never refused Windows PowerShell");
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
}

async function main([mode, program, output]) {
  const facts =
    mode === "shell-refused"
      ? { shell: await refusedShell() }
      : {
          fileIdentity: await fileIdentityFacts(),
          executables: await executableErrors(program),
          processList: { asWritten: await askProcesses(false), named: await askProcesses(true) },
        };
  writeFileSync(output, `${JSON.stringify(facts, null, 1)}\n`);
}

if (isMainModule(import.meta.url)) {
  await main(process.argv.slice(2)).catch((error) => {
    // The same file as the facts, because a run without a worker has no other channel.
    writeFileSync(process.argv[4], `broke: ${error.stack}\n`);
    process.exitCode = 1;
  });
}
