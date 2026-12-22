// Keeps the local CI run from taking over the machine (docs/qa/local-ci.md). Other work runs on the
// same Mac, so a further job starts only while the measured load leaves room for it.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { cpus, freemem, totalmem } from "node:os";

/**
 * A hosted runner has 4 cores and 16 GB, and so does every container. The memory limit is part of
 * the measurement: V8 derives its heap limit from it, and below 15 GB that limit drops from 8 GB to
 * 2 GB, which breaks checks that pass on GitHub.
 */
export const RUNNER_CPUS = 4;
export const RUNNER_MEMORY_BYTES = 16 * 1024 ** 3;
export const LEAST_MACHINE_BYTES = 15 * 1024 ** 3;
const CEILING = 0.9;
/** One more job adds up to four cores, so the machine must be clearly below the ceiling. */
const ADMISSION_CPU = 0.7;
const SETTLE_MS = 20_000;

/** The size of one job container and how many may run at once inside this Docker machine. */
export function containerBudget({ cpuCount, memoryBytes }, requested) {
  const byMemory = Math.floor((memoryBytes * CEILING) / RUNNER_MEMORY_BYTES);
  const byCpu = Math.floor((cpuCount * CEILING) / (RUNNER_CPUS / 2));
  const parallel = Math.max(1, Math.min(byMemory, byCpu, requested ?? Number.POSITIVE_INFINITY));
  return { cpus: Math.min(RUNNER_CPUS, cpuCount), memory: RUNNER_MEMORY_BYTES, parallel };
}

function cpuTimes() {
  let idle = 0;
  let total = 0;
  for (const { times } of cpus()) {
    idle += times.idle;
    total += Object.values(times).reduce((sum, value) => sum + value, 0);
  }
  return { idle, total };
}

/** Open files system-wide; the kernel's table filled once under many containers (2026-12-19). */
export function openFiles(platform = process.platform) {
  if (platform === "darwin") {
    return Number(execFileSync("/usr/sbin/sysctl", ["-n", "kern.num_files"], { encoding: "utf8" }));
  }
  if (platform === "linux") {
    return Number(readFileSync("/proc/sys/fs/file-nr", "utf8").split("\t")[0]);
  }
  return 0;
}

/** Samples the machine and answers whether one more job may start. */
export class LoadMonitor {
  constructor({ now = Date.now, readCpu = cpuTimes, readFiles = openFiles } = {}) {
    this.now = now;
    this.readCpu = readCpu;
    this.readFiles = readFiles;
    this.previous = readCpu();
    this.lastStart = Number.NEGATIVE_INFINITY;
    this.busy = 1;
    this.peak = { cpu: 0, memory: 0, openFiles: 0 };
  }

  sample() {
    const current = this.readCpu();
    const total = current.total - this.previous.total;
    if (total > 0) this.busy = 1 - (current.idle - this.previous.idle) / total;
    this.previous = current;
    this.peak.cpu = Math.max(this.peak.cpu, this.busy);
    this.peak.memory = Math.max(this.peak.memory, 1 - freemem() / totalmem());
    this.peak.openFiles = Math.max(this.peak.openFiles, this.readFiles());
  }

  started() {
    this.lastStart = this.now();
  }

  admits(running, parallel) {
    if (running === 0) return true;
    if (running >= parallel || this.now() - this.lastStart < SETTLE_MS) return false;
    return this.busy < ADMISSION_CPU;
  }
}
