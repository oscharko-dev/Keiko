import { Buffer } from "node:buffer";
import { randomFillSync } from "node:crypto";
import { availableMemory } from "node:process";
import { totalmem } from "node:os";
import { clearInterval, setInterval as schedule } from "node:timers";
import { setInterval, setTimeout as sleep } from "node:timers/promises";
import { URL } from "node:url";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";

const GIB = 1024 ** 3;
const CHUNK = GIB / 8;
const TARGET = 3.75 * GIB;
const MIN_FREE = 3.125 * GIB;
const MAX_FREE = 4.25 * GIB;
const MAX_CHUNKS = 88;

function assertPressure() {
  const available = availableMemory();
  if (available < MIN_FREE || available > MAX_FREE) {
    throw new Error("physical available memory left the qualifying range");
  }
}

/** Keeps allocating until only `free` bytes are left, and gives memory back when others need it. */
async function holdLittle(free) {
  const chunks = [];
  // Never more than the machine has: filled pages that Windows moved away must not end in a machine
  // without any memory to give out, which would end the lab itself.
  const most = Math.floor((totalmem() - free) / CHUNK);
  for await (const _tick of setInterval(100)) {
    const available = availableMemory();
    if (available > free + CHUNK && chunks.length < most) {
      try {
        chunks.push(randomFillSync(Buffer.allocUnsafeSlow(CHUNK)));
      } catch {
        // Windows gives out no more memory: this is as short as it gets.
      }
    } else if (available < free / 2) {
      chunks.pop();
      globalThis.gc();
    }
  }
}

async function holdPressure() {
  const chunks = [];
  for await (const _tick of setInterval(250)) {
    const available = availableMemory();
    if (available > TARGET && chunks.length < MAX_CHUNKS) {
      chunks.push(randomFillSync(Buffer.allocUnsafe(CHUNK)));
    } else if (available < MIN_FREE + CHUNK) {
      chunks.pop();
      globalThis.gc();
    }
  }
}

async function awaitPressure(health) {
  const deadline = Date.now() + 120_000;
  let inRange = 0;
  while (Date.now() < deadline) {
    health();
    const available = availableMemory();
    inRange = available >= MIN_FREE + CHUNK && available <= MAX_FREE - CHUNK ? inRange + 1 : 0;
    if (inRange === 8) return;
    await sleep(250);
  }
  throw new Error("the standard runner did not reach sustained physical memory pressure");
}

/**
 * Runs `exercise` while about `gib` gibibytes are left, and says how much really was free. Windows
 * moves idle memory to its page file, so the figures are what counts, not the wish.
 */
export async function withLittleMemory(gib, exercise) {
  const target = gib * GIB;
  const seen = [];
  const worker = new Worker(new URL(import.meta.url), { workerData: { free: target } });
  let failure;
  worker.on("error", (error) => {
    failure = error;
  });
  const watch = schedule(() => seen.push(availableMemory()), 250);
  try {
    const deadline = Date.now() + 180_000;
    while (availableMemory() > target + 2 * CHUNK && Date.now() < deadline) await sleep(250);
    const reached = availableMemory() <= target + 2 * CHUNK;
    seen.length = 0;
    await exercise();
    if (failure !== undefined) throw failure;
    return { reached, free: freeFigures(seen) };
  } finally {
    clearInterval(watch);
    await worker.terminate();
  }
}

function freeFigures(seen) {
  const sorted = seen.toSorted((left, right) => left - right);
  const inMib = (bytes) => Math.round((bytes ?? 0) / 1024 ** 2);
  return {
    least: inMib(sorted[0]),
    median: inMib(sorted[Math.floor(sorted.length / 2)]),
    most: inMib(sorted.at(-1)),
  };
}

export async function withMemoryPressure(exercise) {
  if (
    process.platform !== "win32" ||
    process.arch !== "x64" ||
    totalmem() < 15 * GIB ||
    totalmem() > 17 * GIB ||
    typeof globalThis.gc !== "function"
  ) {
    throw new Error("memory case requires the Windows 16 GiB standard runner and --expose-gc");
  }
  const worker = new Worker(new URL(import.meta.url), { workerData: "release-lab-memory" });
  let alive = true;
  worker.on("error", () => {
    alive = false;
  });
  worker.on("exit", () => {
    alive = false;
  });
  const health = () => {
    if (!alive) throw new Error("the memory pressure worker exited before the case settled");
  };
  try {
    await awaitPressure(health);
    return await observePressure(exercise, health);
  } finally {
    await worker.terminate();
  }
}

async function observePressure(exercise, health) {
  // The first figure outside the range, so that a failed measurement says by how much.
  let drifted;
  const monitor = schedule(() => {
    const available = availableMemory();
    if (available < MIN_FREE || available > MAX_FREE) drifted ??= available;
  }, 250);
  const assertStable = () => {
    if (drifted !== undefined) {
      const free = Math.round(drifted / 1024 ** 2);
      throw new Error(
        `physical available memory drifted during the Workbench run: ${free} MiB free`,
      );
    }
    health();
    assertPressure();
  };
  try {
    assertStable();
    const result = await exercise(assertStable);
    assertStable();
    return result;
  } finally {
    clearInterval(monitor);
  }
}

if (!isMainThread && workerData === "release-lab-memory" && parentPort !== null) {
  await holdPressure();
} else if (!isMainThread && typeof workerData?.free === "number" && parentPort !== null) {
  await holdLittle(workerData.free);
}
