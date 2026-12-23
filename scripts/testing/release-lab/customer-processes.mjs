import { Buffer } from "node:buffer";
import { execFileSync, spawn } from "node:child_process";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";

const END = "keiko-process-table-end";
// Cmdlets and property reads only, so the watcher also works in Constrained Language Mode. Keiko asks
// its supervisor with this argument whether it runs at all; such a start guards nothing.
const WATCH = [
  "while ($true) {",
  "Get-CimInstance Win32_Process | ForEach-Object {",
  "$probe = if ($_.CommandLine -like '*--probe-stdio-owner*') { ' (probe)' };",
  '"$($_.ProcessId) $($_.ParentProcessId) $($_.CreationDate.Ticks) $($_.Name)$probe" };',
  `"${END}"; Start-Sleep -Milliseconds 100 }`,
].join(" ");

// macOS prints the start time as text and the whole path of the program, which `ww` keeps uncut.
const MAC_WATCH = [
  "while :; do",
  "LC_ALL=C /bin/ps -axwwo pid=,ppid=,lstart=,comm=;",
  `echo ${END}; sleep 0.1; done`,
].join(" ");

export function parseMacProcess(line) {
  const match = /^\s*(\d+)\s+(\d+)\s+(\w{3} \w{3}\s+\d+ [\d:]{8} \d{4})\s+(.+)$/u.exec(line);
  if (match === null) return undefined;
  const [, pid, parent, started, command] = match;
  const created = String(Date.parse(started.replaceAll(/\s+/gu, " ")));
  return { pid: Number(pid), parent: Number(parent), created, name: basename(command.trim()) };
}

export function parseProcess(line) {
  const match = /^(\d+) (\d+) (\d*) (.+)$/u.exec(line.trim());
  if (match === null) return undefined;
  const [, pid, parent, created, name] = match;
  return { pid: Number(pid), parent: Number(parent), created, name };
}

const TICKS_PER_MS = 10_000;
const UNIX_EPOCH_TICKS_MS = 62_135_596_800_000;

/** How long a listed process had been running at `at`; its creation time is the machine's local time. */
export function livedMs({ created }, at) {
  const offsetMs = new Date(at).getTimezoneOffset() * 60_000;
  return at - Math.round(Number(created) / TICKS_PER_MS - UNIX_EPOCH_TICKS_MS + offsetMs);
}

const identity = ({ pid, created }) => `${pid}@${created}`;

/** Every process below one of the given ones. A child never starts before its parent. */
export function descendants(table, roots) {
  const found = new Map();
  const parents = new Map(roots.map((entry) => [entry.pid, entry]));
  let grew = true;
  while (grew) {
    grew = false;
    for (const entry of table) {
      const parent = parents.get(entry.pid) === undefined ? parents.get(entry.parent) : undefined;
      if (parent === undefined || BigInt(entry.created || 0) < BigInt(parent.created || 0))
        continue;
      parents.set(entry.pid, entry);
      found.set(identity(entry), entry);
      grew = true;
    }
  }
  return found;
}

/**
 * The processes one run started below the server. Until `freeze` every new process below the server
 * is the run's; afterwards only children of a known one, so that the server's own cleanup tools
 * are not counted as leftovers.
 */
export class RunProcesses {
  constructor(serverPid, table) {
    this.serverPid = serverPid;
    this.before = new Set(this.belowServer(table).keys());
    this.known = new Map();
    this.frozen = false;
    this.goneAt = undefined;
  }

  belowServer(table) {
    return descendants(
      table,
      table.filter(({ pid }) => pid === this.serverPid),
    );
  }

  /** `goneAt` is the first reading without any process of the run since the last one with some. */
  observe(table, at) {
    const live = this.frozen ? descendants(table, this.parents(table)) : this.belowServer(table);
    for (const [key, entry] of live) if (!this.before.has(key)) this.known.set(key, entry);
    if (this.live(table).length > 0) this.goneAt = undefined;
    else if (this.known.size > 0) this.goneAt ??= at;
  }

  /** Known processes, also ended ones: a child can outlive the parent that just started it. */
  parents(table) {
    const holders = new Map(table.map((entry) => [entry.pid, identity(entry)]));
    return [...this.known.values()].filter(
      (entry) => (holders.get(entry.pid) ?? identity(entry)) === identity(entry),
    );
  }

  freeze() {
    this.frozen = true;
  }

  live(table) {
    return table.filter((entry) => this.known.has(identity(entry)));
  }

  /**
   * How long after the outermost `starter` above it a program began, as Windows noted both; also
   * after they ended. The confined start puts a second supervisor between the first and the runtime.
   */
  startedAfterMs(starter, name) {
    const known = [...this.known.values()];
    const isNamed = (entry, text) => entry.name.toLowerCase() === text.toLowerCase();
    const child = known.find((entry) => isNamed(entry, name));
    const above = ({ pid, parent }) =>
      known.find((entry) => entry.pid === parent && entry.pid !== pid && isNamed(entry, starter));
    let outermost = child && above(child);
    if (outermost === undefined) return undefined;
    for (let next = above(outermost); next !== undefined; next = above(next)) outermost = next;
    return Math.round(Number(BigInt(child.created) - BigInt(outermost.created)) / TICKS_PER_MS);
  }

  named(table, name) {
    return this.live(table).find((entry) => entry.name.toLowerCase() === name.toLowerCase());
  }
}

/**
 * The lab's own PowerShell. A machine that replaces `powershell.exe` replaces it by that name, so the
 * lab then keeps a copy under another one.
 */
export function labPowerShell() {
  const { KEIKO_CUSTOMER_SHELL: copy, SystemRoot = "C:\\Windows" } = process.env;
  return copy || join(SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}

function watcher() {
  if (process.platform === "darwin") return ["/bin/sh", ["-c", MAC_WATCH], parseMacProcess];
  return [labPowerShell(), ["-NoProfile", "-NonInteractive", "-Command", WATCH], parseProcess];
}

const WITH_VALUE = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path"]);
const GIT_COMMANDS = new Set(
  (
    "add apply branch cat-file check-ignore checkout commit config diff diff-index diff-tree fetch " +
    "for-each-ref fsmonitor--daemon gc hash-object init log ls-files ls-tree maintenance merge-base " +
    "prune push read-tree remote rev-list rev-parse show show-ref stash status switch symbolic-ref " +
    "update-index update-ref version worktree write-tree"
  ).split(" "),
);

/** What a program was asked to do as one closed word; its command line itself may name a person. */
export function programPurpose(name, line) {
  if (name.toLowerCase() === "powershell.exe")
    return line.includes("Win32_Process") ? "process-list" : undefined;
  if (name.toLowerCase() !== "git.exe") return undefined;
  const words = (line.match(/(?:[^\s"]|"[^"]*")+/gu) ?? []).slice(1);
  const at = words.findIndex(
    (word, index) => !word.startsWith("-") && !WITH_VALUE.has(words[index - 1]),
  );
  return GIT_COMMANDS.has(words[at]) ? words[at] : undefined;
}

const COMMAND_LINES = [
  "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine } | ForEach-Object {",
  "$line = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($_.CommandLine));",
  '"$($_.ProcessId) $line" }',
].join(" ");

function commandLines() {
  const args = ["-NoProfile", "-NonInteractive", "-Command", COMMAND_LINES];
  const said = execFileSync(labPowerShell(), args, {
    ...{ encoding: "utf8", timeout: 60_000, windowsHide: true, maxBuffer: 2 ** 24 },
  });
  const lines = said.split(/\r?\n/u).map((line) => line.split(" "));
  return new Map(
    lines.map(([pid, text = ""]) => [Number(pid), Buffer.from(text, "base64").toString("utf16le")]),
  );
}

/** Of each given program: whose child it is, for how long it runs, and what it was asked to do. */
export function programFacts(entries, table) {
  if (entries.length === 0) return [];
  const lines = commandLines();
  const names = new Map(table.map(({ pid, name }) => [pid, name.toLowerCase()]));
  return entries.map((entry) => ({
    ...{ name: entry.name.toLowerCase(), pid: entry.pid, parent: entry.parent },
    parentName: names.get(entry.parent) ?? "gone",
    seconds: Math.round(livedMs(entry, Date.now()) / 1_000),
    does: programPurpose(entry.name, lines.get(entry.pid) ?? ""),
  }));
}

/** Reads the machine's process table over and over in one process of its own. */
export function watchProcesses(onTable, onEnd) {
  const [command, args, parse] = watcher();
  const child = spawn(command, args, {
    stdio: ["ignore", "pipe", "inherit"],
    windowsHide: true,
  });
  child.once("error", onEnd);
  child.once("exit", onEnd);
  let table = [];
  createInterface({ input: child.stdout }).on("line", (line) => {
    if (line.trim() === END) {
      onTable(table, Date.now());
      table = [];
      return;
    }
    const entry = parse(line);
    if (entry !== undefined) table.push(entry);
  });
  return {
    close: () => {
      child.removeListener("exit", onEnd);
      child.kill();
    },
  };
}
