// What Windows itself answers a program under the current policy, asked without Keiko (#4931): the
// error of a refused or damaged executable, and whether Windows PowerShell 5.1 lists all processes
// for a program that asks over a private pipe with a small environment. Decides no gate case.
import { execFile, spawn } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { clearTimeout, setTimeout } from "node:timers";
import { isMainModule } from "../../lib/is-main-module.mjs";

const SYSTEM_ROOT = process.env.SystemRoot ?? "C:\\Windows";
const POWERSHELL = join(SYSTEM_ROOT, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
const SMALL = {
  SystemRoot: SYSTEM_ROOT,
  WINDIR: SYSTEM_ROOT,
  SystemDrive: SYSTEM_ROOT.slice(0, 2),
};
const ANSWER_MS = 60_000;
const REFUSAL_MS = 180_000;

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

/** The unsigned program from its allowed place and in the states a protected machine leaves it. */
async function executableErrors(program) {
  const folder = mkdtempSync(join(homedir(), "keiko-lab-facts-"));
  const at = (name) => join(folder, name);
  try {
    copyFileSync(program, at("refused.exe"));
    writeFileSync(at("empty.exe"), "");
    writeFileSync(at("damaged.exe"), "no program");
    mkdirSync(at("folder.exe"));
    copyFileSync(program, at("denied.exe"));
    await execFileAnswerOf("icacls.exe", [
      at("denied.exe"),
      "/deny",
      `${process.env.USERNAME}:(RX)`,
    ]);
    const files = ["refused", "missing", "empty", "damaged", "folder", "denied"];
    const facts = { allowed: await startAnswer(program) };
    for (const name of files) {
      facts[name] = {
        spawn: await startAnswer(at(`${name}.exe`)),
        execFile: await execFileAnswer(at(`${name}.exe`)),
      };
    }
    return facts;
  } finally {
    await execFileAnswerOf("icacls.exe", [at("denied.exe"), "/reset"]);
    rmSync(folder, { recursive: true, force: true });
  }
}

function execFileAnswerOf(name, args) {
  return new Promise((resolve) => {
    execFile(join(SYSTEM_ROOT, "System32", name), args, (error) => resolve(error === null));
  });
}

/** Windows applies a new policy with a delay, so an allowed start is asked again. */
async function refusedShell() {
  const args = ["-NoProfile", "-NonInteractive", "-Command", "exit 0"];
  const deadline = Date.now() + REFUSAL_MS;
  for (;;) {
    const answer = await startAnswer(POWERSHELL, args);
    if (answer.way !== "started")
      return { spawn: answer, execFile: await execFileAnswer(POWERSHELL) };
    if (Date.now() > deadline) throw new Error("the policy never refused Windows PowerShell");
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
}

async function main([mode, program, output]) {
  const facts =
    mode === "shell-refused"
      ? { shell: await refusedShell() }
      : {
          executables: await executableErrors(program),
          processList: { asWritten: await askProcesses(false), named: await askProcesses(true) },
        };
  writeFileSync(output, `${JSON.stringify(facts, null, 1)}\n`);
}

if (isMainModule(import.meta.url)) await main(process.argv.slice(2));
