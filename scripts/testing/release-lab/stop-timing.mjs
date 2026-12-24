// Times `keiko stop` of the installed product and says what ran while it took long. The stop
// timeout is raised far above the default, so a slow stop is measured instead of being forced.
import { execFile, spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { activityLogLines } from "../../lib/customer-shape-evidence.mjs";

const CYCLES = 20;
const SETTLE_MS = 20_000;
const SLOW_MS = 5_000;
const PORT = "4791";

const installDir = resolve(process.argv[2] ?? ".");
const bin = join(installDir, "node_modules", "@oscharko-dev", "keiko", "dist", "cli", "index.js");
const stateDir = mkdtempSync(join(homedir(), ".keiko-stop-timing-"));
const cwd = mkdtempSync(join(tmpdir(), "keiko-stop-timing-"));
const env = { ...process.env, KEIKO_OS_KEYCHAIN: "off" };
const common = [bin];
const flags = ["--host", "127.0.0.1", "--port", PORT, "--state-dir", stateDir];

function keiko(command, ...extra) {
  const result = spawnSync(process.execPath, [...common, command, ...flags, ...extra], {
    cwd,
    env,
    encoding: "utf8",
    timeout: 300_000,
  });
  if (result.status !== 0) {
    throw new Error(`keiko ${command} exited ${String(result.status)}: ${result.stderr}`);
  }
  return result.stdout;
}

async function programsBelow(pid) {
  const query =
    "Get-CimInstance Win32_Process | ForEach-Object { '{0} {1} {2}' -f $_.ProcessId, $_.ParentProcessId, $_.Name }";
  const { stdout } = await promisify(execFile)("powershell.exe", ["-NoProfile", "-Command", query]);
  const all = stdout.split(/\r?\n/u).map((line) => line.trim().split(" "));
  const below = new Set([String(pid)]);
  const names = [];
  for (let grown = true; grown;) {
    grown = false;
    for (const [id, parent, name] of all) {
      if (id && below.has(parent) && !below.has(id)) {
        below.add(id);
        names.push(name);
        grown = true;
      }
    }
  }
  return names;
}

async function timedStop(pid) {
  const startedAt = Date.now();
  const stopping = promisify(execFile)(
    process.execPath,
    [...common, "stop", ...flags, "--stop-timeout", "240"],
    { cwd, env, timeout: 300_000 },
  );
  let programs;
  const ended = new globalThis.AbortController();
  const sample = delay(SLOW_MS, undefined, { signal: ended.signal })
    .then(async () => {
      programs = await programsBelow(pid);
    })
    .catch((error) => {
      if (error.name !== "AbortError") programs = ["sample failed"];
    });
  const { stdout } = await stopping;
  const stopMs = Date.now() - startedAt;
  ended.abort();
  await sample;
  // Segments are read process by process, so the order in time has to be made here.
  const lines = activityLogLines(stateDir)
    .filter((line) => Date.parse(line.ts) >= startedAt)
    .sort((left, right) => Date.parse(left.ts) - Date.parse(right.ts))
    .map((line) => ({
      atMs: Date.parse(line.ts) - startedAt,
      op: line.op,
      ...(line.errorKind === undefined ? {} : { errorKind: line.errorKind }),
    }));
  return { stopMs, forced: stdout.includes("(forced)"), programs, lines };
}

function uiPid() {
  const found = /pid (\d+)/u.exec(keiko("status"));
  if (found === null) throw new Error("keiko status named no process");
  return Number(found[1]);
}

const results = [];
try {
  for (const way of ["settled", "after-restart"]) {
    for (let cycle = 1; cycle <= CYCLES; cycle += 1) {
      keiko("start", "--no-open");
      if (way === "settled") await delay(SETTLE_MS);
      else keiko("restart", "--no-open");
      const result = { way, cycle, ...(await timedStop(uiPid())) };
      results.push(result);
      const lastLine = result.lines.at(-1);
      console.log(
        JSON.stringify({
          way,
          cycle,
          stopMs: result.stopMs,
          forced: result.forced,
          lastLineAtMs: lastLine?.atMs,
          programs: result.programs,
        }),
      );
    }
  }
} finally {
  // A cycle that failed must not leave the server behind; after a good one this finds none.
  spawnSync(process.execPath, [...common, "stop", ...flags], { cwd, env, timeout: 300_000 });
}

const slowest = [...results].sort((left, right) => right.stopMs - left.stopMs).slice(0, 4);
for (const result of slowest) console.log(`SLOWEST ${JSON.stringify(result)}`);
for (const way of ["settled", "after-restart"]) {
  const times = results
    .filter((result) => result.way === way)
    .map((result) => result.stopMs)
    .sort((left, right) => left - right);
  console.log(
    `SUMMARY ${JSON.stringify({
      way,
      stops: times.length,
      minMs: times[0],
      medianMs: times[Math.floor(times.length / 2)],
      maxMs: times.at(-1),
      over10s: times.filter((value) => value > 10_000).length,
    })}`,
  );
}
