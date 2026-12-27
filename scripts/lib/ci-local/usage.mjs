// What one job container uses (docs/qa/local-ci.md). The next run reserves this instead of the whole
// memory limit. Node builtins only: the job agent runs this inside the container.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { clearInterval, setInterval } from "node:timers";

const SAMPLE_MS = 2_000;
/** Where the two versions of Linux control groups keep a container's numbers. */
const SOURCES = [
  {
    used: "memory.current",
    details: "memory.stat",
    cache: /^inactive_file (\d+)$/mu,
    processors: "cpu.stat",
    time: /^usage_usec (\d+)$/mu,
    perSecond: 1e6,
  },
  {
    used: "memory/memory.usage_in_bytes",
    details: "memory/memory.stat",
    cache: /^total_inactive_file (\d+)$/mu,
    processors: "cpuacct/cpuacct.usage",
    time: /^(\d+)$/mu,
    perSecond: 1e9,
  },
];

/** Measures from now on. `stop` returns `{ memory, cpuSeconds }`, or nothing outside a container. */
export function measureUsage(root = "/sys/fs/cgroup", sampleMs = SAMPLE_MS) {
  const source = SOURCES.find(({ used }) => existsSync(join(root, used)));
  if (source === undefined) return { highest: () => undefined, stop: () => ({}) };
  const read = (file) => readFileSync(join(root, file), "utf8");
  const number = (file, pattern) => Number(pattern.exec(read(file))?.[1] ?? 0);
  let memory = 0;
  // File contents the kernel gives back at once are not needed memory.
  const sample = () => {
    memory = Math.max(memory, Number(read(source.used)) - number(source.details, source.cache));
  };
  sample();
  const timer = setInterval(sample, sampleMs);
  timer.unref();
  const stop = () => {
    clearInterval(timer);
    sample();
    const cpuSeconds = Math.round(number(source.processors, source.time) / source.perSecond);
    return { memory, cpuSeconds };
  };
  return { highest: () => memory, stop };
}
