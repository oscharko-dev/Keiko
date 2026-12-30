import { spawnSync } from "node:child_process";
import { availableParallelism, freemem } from "node:os";

const KIB_PER_MIB = 1024;
const SAMPLE_INTERVAL_MS = 30_000;

/** Sum just this Stryker process and its descendants. No invocation text enters the sample. */
function processTreeFootprint(output, root) {
  const processes = output
    .trim()
    .split("\n")
    .map((line) => line.trim().split(/\s+/u).map(Number))
    .filter((fields) => fields.length === 4 && fields.every(Number.isFinite));
  const descendants = new Set([root]);
  const childrenByParent = Map.groupBy(processes, ([, parent]) => parent);
  for (const parent of descendants) {
    for (const [child] of childrenByParent.get(parent) ?? []) descendants.add(child);
  }
  const live = processes.filter(([pid]) => descendants.has(pid));
  if (live.length === 0) return null;
  const rss = live.reduce((sum, [, , kib]) => sum + kib, 0);
  // ps reports the lifetime average for each live process. One busy core contributes 100%.
  const cpu = live.reduce((sum, [, , , percent]) => sum + percent, 0);
  return {
    processes: live.length,
    rssMiB: Math.round(rss / KIB_PER_MIB),
    cpuPercent: Math.round(cpu),
  };
}

function sample(spawn) {
  const ps = spawn("/bin/ps", ["-axo", "pid=,ppid=,rss=,pcpu="], {
    encoding: "utf8",
    env: { LC_ALL: "C" },
    timeout: 1_000,
  });
  return {
    processorCount: availableParallelism(),
    freeMiB: Math.round(freemem() / (KIB_PER_MIB * KIB_PER_MIB)),
    processTree: ps.status === 0 ? processTreeFootprint(ps.stdout, process.pid) : null,
  };
}

function record(stage, measurements) {
  console.log("mutation-part-load: " + JSON.stringify({ stage, ...measurements }));
}

class SecurityMutationLoadReporter {
  constructor(spawn = spawnSync) {
    // A hosted job can vanish without a final report. Keep the last known
    // progress next to the process footprint, without source or mutant data.
    this.progress = { planned: null, completed: 0, timeouts: 0 };
    this.sample = () => ({ ...sample(spawn), ...this.progress });
    record("start", this.sample());
    this.monitor = globalThis
      .setInterval(() => record("sample", this.sample()), SAMPLE_INTERVAL_MS)
      .unref();
  }

  onMutationTestingPlanReady({ mutantPlans }) {
    this.progress.planned = mutantPlans.length;
    record("plan", {
      mutants: mutantPlans.length,
      staticMutants: mutantPlans.filter(({ mutant }) => mutant.static === true).length,
      estimatedTestMs: Math.round(
        mutantPlans.reduce((sum, { netTime }) => sum + (netTime ?? 0), 0),
      ),
    });
  }

  onMutantTested({ status }) {
    this.progress.completed += 1;
    if (status === "Timeout") this.progress.timeouts += 1;
  }

  wrapUp() {
    globalThis.clearInterval(this.monitor);
    record("finish", this.sample());
  }
}

export const strykerPlugins = [
  { kind: "Reporter", name: "keiko-part-load", injectableClass: SecurityMutationLoadReporter },
];
