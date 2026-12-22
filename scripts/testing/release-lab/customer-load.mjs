// Every processor of the machine kept busy at normal priority (#4931), as an indexing or build
// machine is. The measurement counts only when the processors really had no time left.
import { once } from "node:events";
import { availableParallelism, cpus } from "node:os";
import { URL } from "node:url";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";

const ROLE = "keiko-lab-processor-load";
const QUALIFYING_SHARE = 0.9;

function processorTimes() {
  const all = cpus().map(({ times }) => times);
  const total = all.reduce(
    (sum, times) => sum + Object.values(times).reduce((left, right) => left + right, 0),
    0,
  );
  return { total, idle: all.reduce((sum, { idle }) => sum + idle, 0) };
}

/** Which share of the processor time between two readings was used, from 0 to 1. */
export function busyShare(before, after) {
  const total = after.total - before.total;
  return total <= 0 ? 0 : 1 - (after.idle - before.idle) / total;
}

/** Runs the exercise beside spinning threads on every processor; `qualify` judges the busy share. */
export async function onBusyMachine(exercise, qualify, threadsPerProcessor = 1) {
  const before = processorTimes();
  const workers = Array.from(
    { length: availableParallelism() * threadsPerProcessor },
    () => new Worker(new URL(import.meta.url), { workerData: ROLE }),
  );
  let share;
  try {
    // The very first start of the exercise must not run before the threads do.
    await Promise.all(workers.map((worker) => once(worker, "message")));
    await exercise();
    share = busyShare(before, processorTimes());
  } finally {
    await Promise.all(workers.map((worker) => worker.terminate()));
  }
  process.stdout.write(`processors busy: ${Math.round(share * 100)} %\n`);
  qualify(share);
}

export function assertBusy(share) {
  if (share < QUALIFYING_SHARE) {
    throw new Error(`not measured: the processors were only ${Math.round(share * 100)} % busy`);
  }
}

if (!isMainThread && workerData === ROLE) {
  parentPort.postMessage("spinning");
  for (let value = 1; ;) value = (value * 48_271) % 2_147_483_647;
}
