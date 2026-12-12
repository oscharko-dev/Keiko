import { totalmem } from "node:os";

import {
  causeChain,
  createServerLogger,
  keikoStackFrames,
  type ServerLogSink,
} from "@oscharko-dev/keiko-activity-log";
import { activityLogEvent } from "@oscharko-dev/keiko-contracts/runtime/observability";

import { RUNTIME_CONFINEMENT_FAILED_OPERATION } from "./codingRuntimeActivityOperations.js";
import type { DarwinProcessIdsReader } from "./darwinProcessTable.js";
import type { ResourceSamplingSandboxMembership } from "./darwinSandboxMembership.js";
import type { NativeRuntimeResourceLimitReason } from "./runtimeProcessSupervisor.js";

const SAMPLE_INTERVAL_MS = 1_000;

export interface DarwinRuntimeResourceLimits {
  readonly maxResidentBytes: number;
  readonly maxProcesses: number;
}

export function defaultDarwinRuntimeResourceLimits(): DarwinRuntimeResourceLimits {
  return { maxResidentBytes: Math.floor(totalmem() / 4), maxProcesses: 1_024 };
}

interface MonitorOptions {
  readonly runId: string;
  readonly activityLog: ServerLogSink;
  readonly limits: DarwinRuntimeResourceLimits;
  readonly membership: ResourceSamplingSandboxMembership;
  readonly readProcessIds: DarwinProcessIdsReader;
  readonly exhausted: (reason: NativeRuntimeResourceLimitReason) => Promise<void>;
}

/** Observe one run's sampled live process count and sum of resident bytes, including shared pages per member. */
export class DarwinRuntimeResourceMonitor {
  private readonly stopSignal = new AbortController();
  private timer: NodeJS.Timeout | undefined;
  private pending: Promise<void> | undefined;

  public constructor(private readonly options: MonitorOptions) {
    this.schedule();
  }

  /** Drain any current member request before its channel is used for the final sweep. */
  public stop(): Promise<void> {
    this.stopSignal.abort();
    clearTimeout(this.timer);
    return this.pending ?? Promise.resolve();
  }

  private schedule(): void {
    this.timer = setTimeout(() => {
      this.pending = this.poll();
    }, SAMPLE_INTERVAL_MS).unref();
  }

  private async poll(): Promise<void> {
    const reason = await this.observe();
    if (this.stopSignal.signal.aborted) return;
    if (reason === undefined) this.schedule();
    else await this.options.exhausted(reason);
  }

  private async observe(): Promise<NativeRuntimeResourceLimitReason | undefined> {
    const { limits, membership, readProcessIds, activityLog, runId } = this.options;
    try {
      const pids = await readProcessIds();
      const sample = await membership.sampleResources(pids, this.stopSignal.signal);
      if (sample.processes === 0) throw new Error("darwin-resource-scope-unobserved");
      if (sample.processes > limits.maxProcesses) return "native-process-bound";
      if (sample.residentBytes > BigInt(limits.maxResidentBytes)) return "native-memory-bound";
      return undefined;
    } catch (error) {
      if (!this.stopSignal.signal.aborted) {
        const logger = createServerLogger({ sink: activityLog, level: "error" });
        logger.error(() =>
          activityLogEvent(
            RUNTIME_CONFINEMENT_FAILED_OPERATION,
            {
              level: "error",
              correlationId: runId,
              errorKind: error instanceof TypeError ? "validation-failed" : "internal",
            },
            { frames: keikoStackFrames(error), causeChain: causeChain(error) },
          ),
        );
      }
      return "native-resource-monitor-unavailable";
    }
  }
}
