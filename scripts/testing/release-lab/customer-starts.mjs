// Whether Keiko starts again after a stop (#4931), alone and beside many other programs of the person:
// right after they began, while a scanner still looks at them, and once the computer has settled.
import process from "node:process";
import { setTimeout as sleep } from "node:timers/promises";
import { activityLogLines } from "../../lib/customer-shape-evidence.mjs";

const ROUNDS = 5;
const SETTLED_MS = 120_000;
const PATIENT = ["--start-timeout", "120"];
const OPERATIONS = new Set(["cli.lifecycle.health", "process.started"]);
const FIELDS = ["phase", "outcome", "lifeSigns", "unreadableSigns", "healthRetries"];

export const START_WAYS = Object.freeze([
  { name: "starts-alone", starts: ROUNDS },
  { name: "starts-beside-others", starts: ROUNDS, others: true },
  { name: "starts-beside-settled-others", starts: ROUNDS, others: true, settles: true },
]);

/** What Keiko recorded about its starts: closed words, numbers and the time of day. */
export function startFacts(lines) {
  return lines
    .filter(({ op }) => OPERATIONS.has(op))
    .map((line) => {
      const all = { ...line, ...line.extra };
      const words = FIELDS.filter((name) => all[name] !== undefined);
      const at = /T(\d{2}:\d{2}:\d{2}\.\d{3})/u.exec(String(line.ts))?.[1] ?? "untimed";
      return [at, line.op, ...words.map((name) => `${name}=${String(all[name])}`)].join(" ");
    });
}

/** A start that failed costs a person at least one more try, whatever helps in the end. */
export function startsDefect({ rounds, others }, way = {}) {
  if (rounds.length === 0 || (way.others && !others)) return "not-measured";
  const failed = rounds.filter(({ start }) => start.code !== 0);
  const helped = failed.every(({ again, patient }) => again?.code === 0 || patient?.code === 0);
  // A Keiko that never ran has nothing to stop, whatever the stop says.
  if (!helped) return "keiko-did-not-start";
  if (rounds.some(({ stop }) => stop.code !== 0)) return "keiko-did-not-stop";
  return failed.length === 0 ? undefined : "a-start-needed-another-try";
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
    if (facts.patient !== undefined && facts.patient.code !== 0) break;
  }
  return { rounds };
}
