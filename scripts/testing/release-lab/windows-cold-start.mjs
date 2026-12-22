// How long the runtime's own programs need until they identify themselves, as Keiko starts them
// (#4931): the supervisor and the Node.js of the project checks from a fresh copy in a folder of their
// own, the reader from where npm installed it. Its first start after the installation is kept apart from the later ones.
// Times count from the start call, which is where Keiko's own limits begin. The supervisor starts
// without its confinement here; customer-cleanup.mjs times how long a real run's supervisor needs to start the runtime.
import { Buffer } from "node:buffer";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import { performance } from "node:perf_hooks";
import { clearTimeout, setTimeout } from "node:timers";
import { isMainModule } from "../../lib/is-main-module.mjs";
import { median } from "./cleanup-summary.mjs";
import { assertBusy, onBusyMachine } from "./customer-load.mjs";
import { installFrom } from "./customer-package.mjs";

const SUPERVISOR = "keiko-runtime-supervisor.exe";
const READER = "keiko-secure-workspace-read.exe";
const STEP_NODE = "node.exe";
const PROBE_ANSWER = '{"schemaVersion":1,"ownedStdio":"windows-job"}';
// The supervisor's first word: that the program below it exists, or why it does not.
const REFUSED = 3;
const HEADER_BYTES = 14;
const STARTS = 20;
const PRESENT = "present.txt";
// Far above Keiko's own limit of 15 s, so a slow answer is measured and not cut off.
const LIMIT_MS = 120_000;

/** Starts a program, hands it its data and times its first byte on the answering stream. */
export function firstAnswer(
  program,
  args,
  { pipes = 3, answers = 1, enough = HEADER_BYTES, options, handOver } = {},
) {
  return new Promise((resolve) => {
    const started = performance.now();
    let answeredMs;
    let settled = false;
    let exited = false;
    // Settles after the program is gone, so its copy can be removed and the next start is alone.
    const settle = (outcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(limit);
      if (child?.pid === undefined || exited) return resolve(outcome);
      child.once("exit", () => resolve(outcome));
      child.kill();
    };
    const limit = setTimeout(() => settle({ failed: "no answer in time" }), LIMIT_MS);
    let child;
    try {
      child = spawn(program, args, {
        stdio: Array.from({ length: pipes }, () => "pipe"),
        windowsHide: true,
        ...options,
      });
    } catch (error) {
      settle({ failed: error.code ?? "unknown" });
      return;
    }
    child.on("error", (error) => settle({ failed: error.code ?? "unknown" }));
    for (const stream of child.stdio) stream?.on("error", () => undefined);
    const parts = [];
    child.stdio[answers].on("data", (part) => {
      answeredMs ??= Math.round(performance.now() - started);
      parts.push(part);
      const answer = Buffer.concat(parts);
      if (answer.length >= enough) settle({ answeredMs, answer });
    });
    child.on("exit", () => (exited = true));
    child.on("close", (code) => {
      const answer = Buffer.concat(parts);
      settle(answeredMs === undefined ? { failed: `ended with ${code}` } : { answeredMs, answer });
    });
    handOver?.(child.stdio);
  });
}

const EVERY_PROGRAM_NAMES = { SYSTEMROOT: process.env.SystemRoot ?? "" };

async function onFreshCopy(program, use, prefix = "keiko-native-runtime-") {
  const folder = mkdtempSync(join(realpathSync(tmpdir()), prefix));
  const copy = join(folder, basename(program));
  copyFileSync(program, copy);
  try {
    return await use(copy, folder);
  } finally {
    rmSync(folder, { force: true, recursive: true, maxRetries: 10, retryDelay: 100 });
  }
}

/** Only the expected words count, not a refusal or the output of another program. */
export function judged({ failed, answer, answeredMs }, defect) {
  if (failed !== undefined) return { failed };
  const wrong = defect(answer);
  return wrong === undefined ? { answeredMs } : { failed: wrong };
}

export const probeDefect = (answer) =>
  answer.toString("utf8").trim() === PROBE_ANSWER ? undefined : "another answer";

export const versionDefect = (answer) =>
  /^v\d+\.\d+\.\d+\r?\n$/u.test(answer.toString("utf8")) ? undefined : "another answer";

const hasHeader = (answer, magic) =>
  answer.length >= 12 && answer.subarray(0, magic.length).toString("latin1") === magic;

export function launchDefect(answer) {
  if (!hasHeader(answer, "KRS1")) return "another answer";
  if (answer.readUInt16LE(6) !== REFUSED) return undefined;
  return `refused with ${answer.length < HEADER_BYTES ? "nothing" : answer.readUInt16LE(12)}`;
}

/** Status 0 brings the file and 4 says that there is none to read; anything else went wrong. */
export const readDefect = (present) => (answer) => {
  if (!hasHeader(answer, "KSS1")) return "another answer";
  const status = answer.readUInt16LE(6);
  return status === (present ? 0 : 4) ? undefined : `answered with status ${status}`;
};

/** What Keiko asks a copy before it trusts it with real work. */
const probes = (programs) => ({
  "supervisor probe": () =>
    onFreshCopy(programs[SUPERVISOR], async (copy, cwd) => {
      const options = { cwd, env: EVERY_PROGRAM_NAMES };
      const enough = PROBE_ANSWER.length;
      return judged(
        await firstAnswer(copy, ["--probe-stdio-owner"], { enough, options }),
        probeDefect,
      );
    }),
  "step Node.js probe": () =>
    onFreshCopy(
      programs[STEP_NODE],
      async (copy, cwd) => {
        const options = { cwd, env: EVERY_PROGRAM_NAMES };
        const handOver = ([input]) => input.end();
        const enough = "v0.0.0\n".length;
        return judged(
          await firstAnswer(copy, ["--version"], { enough, options, handOver }),
          versionDefect,
        );
      },
      "keiko-step-node-",
    ),
});

async function coldStarts(programs, repository) {
  const { encodeLaunchPacket } =
    await import("../../../packages/keiko-server/dist/coding-runtime/nativeRuntimeProcessProtocol.js");
  const { encodeSecureWorkspaceReadRequest, SECURE_WORKSPACE_TEXT_READ_MAX_BYTES: byteCap } =
    await import("../../../packages/keiko-server/dist/coding-runtime/secureWorkspaceTextReadProtocol.js");
  const readRequest = (relativePath) =>
    encodeSecureWorkspaceReadRequest({ root: repository, relativePath, byteCap });
  const read = async (relativePath) =>
    judged(
      await firstAnswer(programs[READER], [], {
        enough: 12,
        options: { cwd: dirname(programs[READER]), env: {} },
        handOver: ([input]) => input.end(readRequest(relativePath)),
      }),
      readDefect(relativePath === PRESENT),
    );
  return {
    ...probes(programs),
    // The launch packet goes over the control pipe, and the first word back says that the program
    // below the supervisor exists.
    "supervisor start without confinement": () =>
      onFreshCopy(programs[SUPERVISOR], async (copy, cwd) => {
        const packet = encodeLaunchPacket(
          {
            recoveryHandle: randomBytes(16).toString("hex"),
            args: ["-e", "setTimeout(() => undefined, 1000)"],
            env: EVERY_PROGRAM_NAMES,
          },
          { executable: realpathSync(process.execPath), cwd },
        );
        const outcome = await firstAnswer(copy, [], {
          pipes: 5,
          answers: 4,
          options: { cwd, env: EVERY_PROGRAM_NAMES },
          handOver: (stdio) => stdio[3].write(packet),
        });
        return judged(outcome, launchDefect);
      }),
    // The reader has no probe of its own; a question about a missing file is its cheapest answer.
    "reader probe": () => read("missing.txt"),
    "reader start": () => read(PRESENT),
  };
}

export function coldStartSummary(rows) {
  const times = rows.map(({ answeredMs }) => answeredMs).filter((value) => value !== undefined);
  return {
    starts: rows.length,
    answered: times.length,
    medianMs: median(times),
    maximumMs: times.length === 0 ? undefined : Math.max(...times),
    failures: [...new Set(rows.map(({ failed }) => failed).filter((text) => text !== undefined))],
  };
}

function print(facts) {
  process.stdout.write(`cold start ${JSON.stringify(facts)}\n`);
}

const CONDITIONS = {
  idle: (exercise) => exercise(),
  // One spinning thread per processor: the machine has no time left.
  busy: (exercise) => onBusyMachine(exercise, assertBusy),
  // Four of them per processor leave a new program about a fifth of one.
  throttled: (exercise) => onBusyMachine(exercise, assertBusy, 4),
};

async function measure(condition, starts, isFirst, failures) {
  await CONDITIONS[condition](async () => {
    for (const [name, start] of Object.entries(starts)) {
      const rows = [];
      for (let index = 0; index < STARTS; index += 1) rows.push(await start());
      failures.push(...rows.filter(({ failed }) => failed !== undefined).map(() => name));
      // Only the first start of a program in this installation is the first one.
      if (isFirst && !name.includes("start")) {
        print({ condition, name, first: rows.shift() });
      }
      print({
        condition,
        name,
        later: coldStartSummary(rows),
        ms: rows.map((row) => row.answeredMs ?? row.failed),
      });
    }
  });
}

function installedPrograms(installDir) {
  const root = join(installDir, "node_modules");
  const files = readdirSync(root, { recursive: true });
  return Object.fromEntries(
    [SUPERVISOR, READER, STEP_NODE].map((name) => {
      const folder = name === STEP_NODE ? "step-node" : "native";
      const own = join(folder, name);
      const found = files.filter((entry) => entry.endsWith(`${sep}${own}`));
      if (found.length !== 1) throw new Error(`expected one installed ${name}`);
      return [name, join(root, found[0])];
    }),
  );
}

async function main([first, ...source]) {
  if (!(first in CONDITIONS)) throw new Error("usage: windows-cold-start.mjs CONDITION SOURCE");
  const root = mkdtempSync(join(realpathSync(homedir()), "keiko-cold-start-"));
  try {
    const artifact = installFrom(join(root, "consumer"), source);
    const repository = join(root, "project");
    mkdirSync(repository);
    writeFileSync(join(repository, PRESENT), "present\n");
    const starts = await coldStarts(installedPrograms(artifact.installDir), repository);
    const order = [first, ...Object.keys(CONDITIONS).filter((name) => name !== first)];
    const failures = [];
    for (const condition of order) await measure(condition, starts, condition === first, failures);
    if (failures.length > 0) {
      const names = [...new Set(failures)].join(", ");
      throw new Error(`${failures.length} starts gave no expected answer: ${names}`);
    }
  } finally {
    rmSync(root, { force: true, recursive: true, maxRetries: 3 });
  }
}

if (isMainModule(import.meta.url)) await main(process.argv.slice(2));
