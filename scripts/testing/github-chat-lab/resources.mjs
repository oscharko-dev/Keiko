import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { cpus, totalmem } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { LabError, requireLab } from "./lab-session.mjs";

const MAX_FRACTION = 0.9;

function cpuTotals() {
  let total = 0;
  let idle = 0;
  for (const core of cpus()) {
    total += Object.values(core.times).reduce((sum, item) => sum + item, 0);
    idle += core.times.idle;
  }
  return { total, idle };
}

function macAvailableBytes() {
  const fields = execFileSync("/usr/bin/vm_stat", {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  const pageSize = Number(/page size of (\d+)/u.exec(fields)?.[1]);
  const pages = ["free", "inactive", "speculative"].map((kind) =>
    Number(new RegExp(`^Pages ${kind}:\\s*(\\d+)`, "mu").exec(fields)?.[1]),
  );
  return pageSize * pages.reduce((sum, count) => sum + count, 0);
}

function availableMemory() {
  if (process.platform === "darwin") return macAvailableBytes();
  if (process.platform !== "linux") throw new LabError("host-resource-probe-unavailable");
  const fields = readFileSync("/proc/meminfo", "utf8");
  return Number(/^MemAvailable:\s*(\d+)\s+kB$/mu.exec(fields)?.[1]) * 1024;
}

export function assertHeadroom({ cpuFraction, memoryFraction }) {
  requireLab(
    Number.isFinite(cpuFraction) &&
      Number.isFinite(memoryFraction) &&
      cpuFraction >= 0 &&
      memoryFraction >= 0,
    "host-resource-probe-unavailable",
  );
  requireLab(cpuFraction <= MAX_FRACTION, "host-cpu-limit-exceeded");
  requireLab(memoryFraction <= MAX_FRACTION, "host-memory-limit-exceeded");
}

function hostSampler() {
  let previous = cpuTotals();
  return () => {
    const current = cpuTotals();
    const total = current.total - previous.total;
    const idle = current.idle - previous.idle;
    previous = current;
    return {
      cpuFraction: total > 0 ? (total - idle) / total : Number.NaN,
      memoryFraction: 1 - availableMemory() / totalmem(),
    };
  };
}

async function sampleUntilFinished(sample, signal, pollMs) {
  for (;;) {
    await delay(pollMs, undefined, { signal });
    assertHeadroom(sample());
  }
}

/** Sample at admission and throughout the single owned journey. The adapter cooperates with the signal. */
export async function withResourceGuard(run, { sample = hostSampler(), pollMs = 1000 } = {}) {
  await delay(pollMs);
  assertHeadroom(sample());
  const controller = new globalThis.AbortController();
  const watchdog = sampleUntilFinished(sample, controller.signal, pollMs).catch((error) => {
    if (controller.signal.aborted) return;
    controller.abort(error);
  });
  try {
    const result = await run(controller.signal);
    if (controller.signal.aborted) throw controller.signal.reason;
    return result;
  } catch (error) {
    // A journey that stops on the guard's abort reports the crossed ceiling, not the abort itself.
    if (controller.signal.aborted && controller.signal.reason instanceof Error)
      throw controller.signal.reason;
    throw error;
  } finally {
    controller.abort();
    await watchdog;
  }
}
