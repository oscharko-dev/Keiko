// What a person can do after a run, across a real restart of the computer (#4931). No hosted runner can
// restart, so this runs on a machine of its own, in the desktop session of a standard account, and
// windows-reboot-chain.ps1 restarts it between the two parts. The first part installs Keiko, gives it
// tasks, stops and starts it; the second one goes on with the same state, address and browser.
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  appendFileSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { setTimeout as sleep } from "node:timers/promises";
import { URL } from "node:url";
import { activityLogLines } from "../../lib/customer-shape-evidence.mjs";
import { startCustomerShapeLiteLlmTwin } from "../../lib/customer-shape-litellm-twin.mjs";
import { isMainModule } from "../../lib/is-main-module.mjs";
import { TERMINAL_STATES } from "../coding-workbench-lab/lab-common.mjs";
import { installFrom } from "./customer-package.mjs";
import { watchProcesses } from "./customer-processes.mjs";
import { installedProduct, setupProduct } from "./customer-product.mjs";
import {
  Bench,
  command,
  confirm,
  goOn,
  MORE,
  newPrograms,
  recordedFacts,
  runBrokenWay,
} from "./customer-run-recovery.mjs";
import { openAgain } from "./customer-window.mjs";
import { prepareWorkbench, until } from "./customer-workbench.mjs";
import { holdersOf } from "./windows-open-files.mjs";

const PROFILE = "windows-run-recovery";
const READY_MS = 120_000;
const TOLD = 700;

/** The first part: a task that changes files, the next one, a stop and a start, and one more. */
const BEFORE = { all: true, finishes: true, tries: [MORE, "restart", MORE] };
/** The second part, after the restart: the user's report says that one more task runs through. */
const AFTER = { all: true, tries: ["same-window", MORE, "restart", MORE] };

const read = (file) => JSON.parse(readFileSync(file, "utf8"));
const write = (file, value) => writeFileSync(file, JSON.stringify(value));

/** Windows PowerShell under its own name, as Keiko starts it. */
function shellAnswers() {
  const { SystemRoot = "C:\\Windows" } = process.env;
  const shell = join(SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const from = Date.now();
  const { error, status } = spawnSync(shell, ["-NoProfile", "-Command", "exit 0"], {
    windowsHide: true,
    timeout: 60_000,
  });
  return { shell: error?.code ?? `exit ${String(status)}`, ms: Date.now() - from };
}

/** An unsigned program, as Keiko's own helpers are. */
function unsignedAnswers() {
  const { KEIKO_CHAIN_CANARY: canary } = process.env;
  const { error, status } = spawnSync(canary, [], { windowsHide: true, timeout: 60_000 });
  return error?.code ?? `exit ${String(status)}`;
}

/** How long every Windows PowerShell of this round waits before it answers. */
const delayOf = (round) => Number(/^slow-(\d+)$/u.exec(round)?.[1] ?? 0) * 1_000;

/** The policy of the round has to be the one Windows applies to this account by now. */
async function assertRound(round) {
  let answer;
  const asNamed = () => {
    answer = { ...shellAnswers(), unsigned: unsignedAnswers() };
    const refusesShell = answer.shell !== "exit 0";
    const refusesUnsigned = answer.unsigned !== "exit 0";
    return (
      refusesShell === (round === "shell-refused") &&
      refusesUnsigned === ["shell-refused", "helper-refused"].includes(round) &&
      answer.ms >= delayOf(round)
    );
  };
  await until(asNamed, READY_MS, "not measured: the rules are not those of this round").catch(
    (error) => {
      throw new Error(`${error.message}: ${JSON.stringify(answer)}`);
    },
  );
  return answer;
}

const programs = (table) =>
  table.map(({ name, pid, parent, created }) => ({ name, pid, parent, created }));

/** A question to Windows that fails costs only itself, never the tasks around it. */
function holdersBelow(folder) {
  try {
    return holdersOf(folder) ?? "unread";
  } catch (error) {
    return `unread: ${String(error.code ?? error.name)}`;
  }
}

/** What stands on the machine after one step: our programs, everything new, and who holds a file. */
function standing(bench) {
  const { table, baseline, context } = bench;
  const server = bench.serverPid();
  const known = new Set(["node.exe", "opencode.exe", "git.exe", "keiko-runtime-supervisor.exe"]);
  const ours = table.filter(({ name, pid }) => known.has(name.toLowerCase()) || pid === server);
  const holders = holdersBelow(join(context.stateDir, "coding-runtime"));
  const named = (pid) => table.find((entry) => entry.pid === pid)?.name ?? "ended";
  return {
    server,
    ours: programs(ours),
    fresh: newPrograms(baseline, table),
    holders: Array.isArray(holders)
      ? holders.map((pid) => `${named(pid)} ${String(pid)}`)
      : holders,
  };
}

const short = ({ step, outcome, lockedBy, state, failureCode, code, reason, ...rest }) => ({
  ...{ step, outcome, lockedBy, state, failureCode, code, reason },
  ...{ confirmed: rest.confirmed, wrote: rest.wrote, serverWentOn: rest.serverWentOn },
  ...{ serverWentOnLater: rest.serverWentOnLater, leftAfterStop: rest.leftAfterStop },
  // The longest texts last, because a line of the summary is cut.
  ...{ stop: rest.stop, start: rest.start },
});

/** The short text comes first and stays short; everything else is only on this machine. */
class Report {
  constructor(folder, title) {
    this.summary = join(folder, "summary.txt");
    this.title = title;
    this.say("began");
  }

  say(words, facts) {
    const text = facts === undefined ? words : `${words} ${JSON.stringify(facts)}`;
    const line = `${new Date().toISOString().slice(11, 19)} ${this.title} ${text}`;
    process.stdout.write(`${line}\n`);
    appendFileSync(this.summary, `${line.slice(0, TOLD)}\n`);
  }
}

/** Runs `work` with a list of all processes that is read over and over. */
async function watched(context, work) {
  let table = [];
  let bench;
  const watcher = watchProcesses(
    (seen) => {
      table = seen;
      bench?.observe(seen);
    },
    () => process.stdout.write("the process table was not readable any more\n"),
  );
  try {
    await until(() => table.length > 0, READY_MS, "the process table stayed unreadable");
    bench = new Bench(context, table);
    bench.baseline = table;
    return await work(bench);
  } finally {
    watcher.close();
  }
}

function tellSteps(bench, report) {
  bench.tell = async (step) => {
    // What ends by itself has ended by then.
    await sleep(3_000);
    const { fresh, holders, ours, server } = standing(bench);
    process.stdout.write(`${JSON.stringify({ step, server, ours, fresh, holders })}\n`);
    report.say(`after ${step}:`, { server, fresh: counted(fresh), holders });
  };
}

function counted(names) {
  const times = new Map();
  for (const name of names) times.set(name, (times.get(name) ?? 0) + 1);
  return [...times].map(([name, count]) => (count > 1 ? `${String(count)}x ${name}` : name));
}

/** What was reported: a task that finished asks for a recovery, and confirming it frees nothing. */
export const showsTheLock = ({ state, answers }) =>
  state === "recovery-required" && answers[0]?.outcome === "locked";

/** Without the reported lock before the restart, the time after it would answer nothing. */
function tellShown(facts, report) {
  const { KEIKO_CHAIN_SHOWN: file } = process.env;
  if (!file) return;
  const shown = showsTheLock(facts);
  report.say(shown ? "shows the reported lock" : "NOT the reported lock");
  // The driver ends the chain without this file, also when this part broke before it came here.
  if (shown) writeFileSync(file, "shown");
}

/** The runs as Keiko's own log has them; a log that is missing must not hide why the part broke. */
function tellRuns({ stateDir }, report) {
  let lines;
  try {
    lines = activityLogLines(stateDir);
  } catch (error) {
    report.say(`no readable Activity Log: ${String(error.code ?? error.name)}`);
    return;
  }
  for (const line of lines.filter(({ op }) => op === "coding-runtime.run.settled")) {
    const facts = recordedFacts(lines, line.correlationId);
    process.stdout.write(`run ${line.correlationId}\n  ${facts.join("\n  ")}\n`);
    report.say(facts.findLast((fact) => fact.startsWith("coding-runtime.run.settled")) ?? "");
  }
}

function installOnce(folder, source) {
  const file = join(folder, "installed.json");
  if (!existsSync(file)) {
    const { installDir } = installFrom(join(folder, "consumer"), source);
    write(file, { installDir });
  }
  return read(file);
}

async function firstPart({ folder, round, saved, report, source }) {
  const artifact = installOnce(folder, source);
  rmSync(saved, { force: true });
  // A folder of its own, because a machine that was switched off begins this part again.
  const root = mkdtempSync(join(folder, "r-"));
  const twin = await startCustomerShapeLiteLlmTwin({});
  const context = await setupProduct(root, PROFILE, artifact, twin);
  const { port, pairingSecret } = context;
  const twinPort = Number(new URL(twin.baseUrl).port);
  try {
    await watched(context, async (bench) => {
      tellSteps(bench, report);
      report.say(
        "keiko start:",
        command(() => context.start(true)),
      );
      const leaves = async (window) => {
        const kept = await window.page().context().storageState();
        write(saved, { root, port, pairingSecret, twinPort, kept, worktree: bench.root });
      };
      const way = { name: round, ...BEFORE, leaves };
      const facts = await runBrokenWay(bench, await prepareWorkbench(context), way);
      const { state, stoppedAs, confirmed, reportOffered, changed, kept, answers } = facts;
      report.say("first task:", { state, stoppedAs, confirmed, reportOffered, changed, kept });
      for (const answer of answers) report.say("then", short(answer));
      tellShown(facts, report);
    });
  } finally {
    tellRuns(context, report);
    // Keiko stays as the person leaves it: the restart of the computer ends it.
    await twin.close();
  }
}

async function secondPart({ folder, round, saved, report }) {
  const { root, port, pairingSecret, twinPort, kept, worktree } = read(saved);
  const twin = await startCustomerShapeLiteLlmTwin({ port: twinPort });
  const place = { root, profile: PROFILE, port, pairingSecret };
  const context = installedProduct(place, read(join(folder, "installed.json")), twin);
  try {
    await watched(context, async (bench) => {
      tellSteps(bench, report);
      report.say(
        "keiko start:",
        command(() => context.start(true)),
      );
      await bench.tell("the restart of the computer");
      bench.root = worktree;
      const work = async ({ window, workbench, picture }) => {
        await sleep(5_000);
        await picture("opened.png");
        const state = await window.getAttribute("data-state");
        const over = TERMINAL_STATES.includes(state);
        report.say("the window opens:", { state, over, confirmed: await confirm(window) });
        const answers = await goOn(
          bench,
          { name: round, ...AFTER },
          { window, picture, workbench },
        );
        for (const answer of answers) report.say("then", short(answer));
      };
      await openAgain(context, { name: `${round}-after`, kept, work });
      report.say(
        "keiko stop:",
        command(() => context.stop(true)),
      );
      await bench.tell("the last stop");
    });
  } finally {
    tellRuns(context, report);
    await twin.close();
  }
}

async function main([round, part, results, ...source]) {
  // One chain never goes on with the installation or the state of an earlier one.
  const folder = join(realpathSync(homedir()), `keiko-chain-${process.env.KEIKO_CHAIN_ID ?? "0"}`);
  mkdirSync(folder, { recursive: true });
  const report = new Report(results, `${round} ${part}`);
  const saved = join(folder, `${round}.json`);
  try {
    const answer = await assertRound(round);
    report.say("Windows PowerShell:", answer);
    const place = { folder, round, saved, report, source };
    await (part === "before" ? firstPart(place) : secondPart(place));
    report.say("ended");
  } catch (error) {
    process.stdout.write(`${error.stack}\n`);
    report.say(`broke: ${error.message.split("\n")[0].slice(0, 300)}`);
    process.exitCode = 1;
  }
}

if (isMainModule(import.meta.url)) {
  await main(process.argv.slice(2));
  // Whatever is still open must not keep the machine from its restart.
  process.exit();
}
