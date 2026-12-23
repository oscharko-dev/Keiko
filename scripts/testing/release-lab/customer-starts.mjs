// Whether Keiko starts again after a stop (#4931), alone and beside many other programs of the person:
// right after they began, while a scanner still looks at them, and once the computer has settled.
import { execFileSync } from "node:child_process";
import { cpus, freemem } from "node:os";
import { performance } from "node:perf_hooks";
import process from "node:process";
import { setTimeout as sleep } from "node:timers/promises";
import { activityLogLines } from "../../lib/customer-shape-evidence.mjs";
import { labPowerShell } from "./customer-processes.mjs";
import { ORPHANS } from "./windows-stale-parent.mjs";

const ROUNDS = 5;
const FEWER_ROUNDS = 3;
const FEWER = 100;
const SETTLED_MS = 120_000;
const PATIENT = ["--start-timeout", "120"];
const STARTS = {
  operations: ["cli.lifecycle.health", "process.started"],
  fields: ["phase", "outcome", "lifeSigns", "unreadableSigns", "healthRetries"],
};
const ACTIVATION = {
  operations: ["gateway.activation.persistence", "security.windows-owner-private.refused"],
  fields: ["change", "reason", "count", "ownerCheck", "phase", "failureKind", "causeKind"],
};

export const START_WAYS = Object.freeze([
  { name: "starts-alone", starts: ROUNDS },
  { name: "starts-beside-fewer", starts: FEWER_ROUNDS, others: FEWER, settles: true },
  { name: "starts-beside-others", starts: ROUNDS, others: true },
  { name: "starts-beside-settled-others", starts: ROUNDS, others: true, settles: true },
]);

/** The recorded lines of some operations: closed words, numbers and the time of day. */
function factsOf(lines, { operations, fields }) {
  return lines
    .filter(({ op }) => operations.includes(op))
    .map((line) => {
      const all = { ...line, ...line.extra };
      const words = fields.filter((name) => all[name] !== undefined);
      const at = /T(\d{2}:\d{2}:\d{2}\.\d{3})/u.exec(String(line.ts))?.[1] ?? "untimed";
      return [at, line.op, ...words.map((name) => `${name}=${String(all[name])}`)].join(" ");
    });
}

/** What Keiko recorded about its starts. */
export const startFacts = (lines) => factsOf(lines, STARTS);

/** What the starts of Keiko recorded about the activated model and the file that remembers it. */
export const activationFacts = (lines) => factsOf(lines, ACTIVATION);

/** A start that failed costs a person at least one more try, whatever helps in the end. */
export function startsDefect({ rounds, others = 0 }, way = {}) {
  // Beside a few of the programs it was started with, the computer is not the one this way names.
  const wanted = way.others === true ? ORPHANS : (way.others ?? 0);
  if (rounds.length === 0 || others < wanted / 2) return "not-measured";
  const failed = rounds.filter(({ start }) => start.code !== 0);
  const helped = failed.every(({ again, patient }) => again?.code === 0 || patient?.code === 0);
  // A Keiko that never ran has nothing to stop, whatever the stop says.
  if (!helped) return "keiko-did-not-start";
  if (rounds.some(({ stop }) => stop.code !== 0)) return "keiko-did-not-stop";
  return failed.length === 0 ? undefined : "a-start-needed-another-try";
}

/** How busy the processors were between two readings of their times, in percent. */
export function busyShare(before, after) {
  const sum = (all, pick) => all.reduce((total, { times }) => total + pick(times), 0);
  const whole = (times) => Object.values(times).reduce((total, time) => total + time, 0);
  const passed = sum(after, whole) - sum(before, whole);
  const idle = sum(after, ({ idle }) => idle) - sum(before, ({ idle }) => idle);
  return passed <= 0 ? "unknown" : Math.round(100 * (1 - idle / passed));
}

function took(program, args) {
  const began = performance.now();
  try {
    execFileSync(program, args, { stdio: "ignore", windowsHide: true, timeout: 120_000 });
  } catch {
    return "failed";
  }
  return Math.round(performance.now() - began);
}

/** How fast the computer is without Keiko: a slow start on a slow computer is another finding. */
async function computerFacts() {
  const before = cpus();
  await sleep(2_000);
  return {
    busyPercent: busyShare(before, cpus()),
    freeMegabytes: Math.round(freemem() / 2 ** 20),
    emptyNodeMs: took(process.execPath, ["-e", "0"]),
    emptyShellMs: took(labPowerShell(), ["-NoProfile", "-NonInteractive", "-Command", "exit 0"]),
  };
}

/** Prints what the log gained since `told` facts; a log that cannot be read is said, not thrown. */
function tellNewFacts(context, name, told) {
  let facts;
  try {
    facts = startFacts(activityLogLines(context.stateDir));
  } catch {
    process.stdout.write(`${name} no-readable-log\n`);
    return told;
  }
  for (const fact of facts.slice(told)) process.stdout.write(`${name} ${fact}\n`);
  return facts.length;
}

/** `tell` runs one command of Keiko and answers with its code, its duration and what it printed. */
function oneRound(context, tell) {
  const start = tell(() => context.start(true));
  const facts = { start };
  if (start.code !== 0) facts.again = tell(() => context.start(true));
  if (start.code !== 0 && facts.again.code !== 0)
    facts.patient = tell(() => context.start(true, PATIENT));
  facts.stop = tell(() => context.stop(true));
  return facts;
}

export async function runStarts(context, way, tell) {
  if (way.settles) await sleep(SETTLED_MS);
  const rounds = [];
  let told = 0;
  while (rounds.length < way.starts) {
    const facts = oneRound(context, tell);
    rounds.push(facts);
    // At once: what a case that runs out of time has measured until then still counts.
    process.stdout.write(`${way.name} round ${JSON.stringify(facts)}\n`);
    told = tellNewFacts(context, way.name, told);
    // Afterwards, so that these programs do not prepare the computer for the start.
    process.stdout.write(`${way.name} computer ${JSON.stringify(await computerFacts())}\n`);
    if (facts.patient !== undefined && facts.patient.code !== 0) break;
  }
  return { rounds };
}
