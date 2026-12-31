// Tells the launcher that an upgrade of stored data is at work (#4358 follow-up).
//
// SQLite runs a migration as one blocking call, so the main thread cannot record a step meanwhile.
// This thread records one only while the process does measurable work: it reads the processor time
// and the disk operations of the process once a second and writes a sign when they grew. A process
// that waits for something that never comes uses neither, writes nothing, and is still found out.
import { Worker } from "node:worker_threads";

export interface DataUpgradeWatchInput {
  readonly fd: number;
  /** One shared counter, so every record of either thread has a new token. */
  readonly counter: Int32Array<SharedArrayBuffer>;
  /** The record without its counter: what stands before it and what follows it. */
  readonly before: string;
  readonly after: string;
  readonly counterWidth: number;
  readonly intervalMs?: number | undefined;
}

const ENDED = 0;
const WRITING = 1;
/** Two percent of one processor; an idle process with its watch stays far below. */
const WORKING_CPU_MICROS_PER_MS = 20;
/** More disk operations between two looks than the watch and an idle process make themselves. */
const WORKING_DISK_OPERATIONS = 8;

// A module of its own would be one more file to find in every package form; the source is short.
const WATCH_SOURCE = `
const { workerData: input } = require("node:worker_threads");
const { writeSync } = require("node:fs");
const state = new Int32Array(input.state);
const counter = new Int32Array(input.counter);
const measure = () => {
  const { fsRead, fsWrite } = process.resourceUsage();
  const all = process.cpuUsage(), own = process.threadCpuUsage();
  return { cpu: all.user + all.system - own.user - own.system, disk: fsRead + fsWrite };
};
let last = measure();
while (Atomics.wait(state, ${String(ENDED)}, 0, input.intervalMs) === "timed-out") {
  const now = measure();
  const worked =
    now.cpu - last.cpu > input.intervalMs * ${String(WORKING_CPU_MICROS_PER_MS)} ||
    now.disk - last.disk > ${String(WORKING_DISK_OPERATIONS)};
  last = now;
  if (!worked) continue;
  Atomics.store(state, ${String(WRITING)}, 1);
  try {
    if (Atomics.load(state, ${String(ENDED)}) === 0) {
      const token = String(Atomics.add(counter, 0, 1) + 1).padStart(input.counterWidth, "0");
      const line = input.before + token + input.after;
      writeSync(input.fd, line, 0, "ascii");
    }
  } finally {
    Atomics.store(state, ${String(WRITING)}, 0);
    Atomics.notify(state, ${String(WRITING)});
  }
}
`;

/** Starts the watch; the returned function ends it and returns once no write is under way. */
export function watchDataUpgrade(input: DataUpgradeWatchInput, failed: () => void): () => void {
  const state = new Int32Array(new SharedArrayBuffer(8));
  const worker = new Worker(WATCH_SOURCE, {
    eval: true,
    // Inherited flags such as --input-type=module would change how the source is evaluated.
    execArgv: [],
    workerData: {
      fd: input.fd,
      state: state.buffer,
      counter: input.counter.buffer,
      before: input.before,
      after: input.after,
      counterWidth: input.counterWidth,
      intervalMs: input.intervalMs ?? 1_000,
    },
  });
  worker.once("error", failed);
  worker.unref();
  return (): void => {
    Atomics.store(state, ENDED, 1);
    Atomics.notify(state, ENDED);
    while (Atomics.load(state, WRITING) === 1) Atomics.wait(state, WRITING, 1, 50);
  };
}
