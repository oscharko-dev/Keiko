// Keeps the local CI run from taking over the machine (docs/qa/local-ci.md). Other work runs on the
// same Mac, so a further job starts only while the measured load leaves room for it.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { cpus, totalmem } from "node:os";

/**
 * A hosted runner has 4 cores and 16 GB. A container gets as much memory and up to as many cores.
 * The memory limit is part of the measurement: V8 derives its heap limit from it, and below 15 GB
 * that limit drops from 8 GB to 2 GB, which breaks checks that pass on GitHub.
 */
const RUNNER_CPUS = 4;
export const RUNNER_MEMORY_BYTES = 16 * 1024 ** 3;
export const LEAST_MACHINE_BYTES = 15 * 1024 ** 3;
const CEILING = 0.9;
/** One processor in eight stays for what no container limit holds: macOS jobs, engine, other work. */
const OUTSIDE_SHARE = 8;
/** A job averages about two processors. */
const JOB_CPUS = 2;
/** Room above the highest use seen, because no two runs are alike. */
const MARGIN = 1.25;
const LEAST_NEED_BYTES = 4 * 1024 ** 3;
/** One more job adds up to four cores, so the machine must be clearly below the ceiling. */
const ADMISSION_CPU = 0.7;
const SETTLE_MS = 20_000;
/** Over a shorter span the processor times say nothing about the load. */
const LEAST_SPAN_MS = 1_000;

/**
 * The limits of one job container and of all together inside this Docker machine. Every job container is
 * bound to the same `processors`, so together they never get more than that, however many run: 12 of 16,
 * which leaves the rest of the 90 % for what runs beside them. macOS jobs have no such limit and reached
 * 96 % beside 12 (2026-12-23), so a run with them `beside` the containers leaves as much again: 10 of 16.
 * The memory limit is no reservation: `neededMemory` of all running jobs stays within `containerMemory`.
 */
export function containerBudget({ cpuCount, memoryBytes }, requested, beside = false) {
  const share = Math.floor(cpuCount / OUTSIDE_SHARE);
  const outside = beside ? 2 * share : share;
  const processors = Math.max(1, Math.floor(cpuCount * CEILING) - outside);
  const byCpu = Math.max(1, Math.floor(processors / JOB_CPUS));
  return {
    cpus: Math.min(RUNNER_CPUS, processors),
    processors,
    memory: RUNNER_MEMORY_BYTES,
    containerMemory: memoryBytes * CEILING,
    parallel: Math.min(byCpu, requested ?? Number.POSITIVE_INFINITY),
  };
}

/** The memory to keep free for a job: what it used before with a margin, or its limit when unknown. */
export function neededMemory(known) {
  if (known?.memory === undefined) return RUNNER_MEMORY_BYTES;
  return Math.min(RUNNER_MEMORY_BYTES, Math.max(LEAST_NEED_BYTES, known.memory * MARGIN));
}

/** Memory a new program can use, in bytes. On macOS "free" leaves out what caches give back. */
export function availableMemory(platform = process.platform, run = execFileSync) {
  if (platform === "darwin") {
    const report = run("/usr/bin/vm_stat", [], { encoding: "utf8" });
    const pageSize = Number(/page size of (\d+) bytes/u.exec(report)?.[1]);
    const pages = ["free", "inactive", "speculative", "purgeable"].map((kind) =>
      Number(new RegExp(String.raw`Pages ${kind}: +(\d+)`, "u").exec(report)?.[1]),
    );
    return pageSize * pages.reduce((sum, count) => sum + count, 0);
  }
  const kilobytes = /^MemAvailable: +(\d+) kB$/mu.exec(readFileSync("/proc/meminfo", "utf8"))?.[1];
  return Number(kilobytes) * 1024;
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
  lastStart = Number.NEGATIVE_INFINITY;
  busy = 1;
  available = 0;
  peak = { cpu: 0, memory: 0, openFiles: 0 };
  /** The jobs that ran since the last processor reading. */
  since = new Set();

  constructor({
    now = Date.now,
    readCpu = cpuTimes,
    readFiles = openFiles,
    readMemory = availableMemory,
    memoryBytes = totalmem(),
  } = {}) {
    this.now = now;
    this.readMemory = readMemory;
    this.memoryBytes = memoryBytes;
    this.readCpu = readCpu;
    this.readFiles = readFiles;
    this.previous = readCpu();
    this.sampled = now();
  }

  sampleCpu() {
    if (this.now() - this.sampled < LEAST_SPAN_MS) return;
    this.sampled = this.now();
    const current = this.readCpu();
    const total = current.total - this.previous.total;
    if (total > 0) this.busy = 1 - (current.idle - this.previous.idle) / total;
    this.previous = current;
    const ran = [...this.since];
    this.since.clear();
    if (this.busy <= this.peak.cpu) return;
    this.peak.cpu = this.busy;
    // Which jobs ran in the span that was the busiest: the peak alone cannot be acted on.
    this.peak.cpuWhile = ran;
  }

  /** `ran` names the jobs that ran since the last call, the ones that have ended included. */
  sample(ran = []) {
    for (const name of ran) this.since.add(name);
    this.sampleCpu();
    this.available = this.readMemory();
    this.peak.memory = Math.max(this.peak.memory, 1 - this.available / this.memoryBytes);
    this.peak.openFiles = Math.max(this.peak.openFiles, this.readFiles());
  }

  started() {
    this.lastStart = this.now();
  }

  /** Whether a job that needs `memory` may start next to `running` others. */
  admits(running, parallel, memory) {
    if (running === 0) return true;
    if (running >= parallel || this.now() - this.lastStart < SETTLE_MS) return false;
    const reserve = this.memoryBytes * (1 - CEILING);
    return this.busy < ADMISSION_CPU && this.available > memory + reserve;
  }
}
