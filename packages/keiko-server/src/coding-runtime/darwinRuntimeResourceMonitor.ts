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

type SampleRecipient = (candidates: ReturnType<DarwinProcessIdsReader>) => void;

/** Share one fresh host enumeration per round. Membership remains a separate proof for each run. */
class DarwinRuntimeSamplingRounds {
  private readonly waiting = new Set<SampleRecipient>();
  private timer: NodeJS.Timeout | undefined;
  private reading = false;

  constructor(private readonly readProcessIds: DarwinProcessIdsReader) {}

  request(sample: SampleRecipient): void {
    this.waiting.add(sample);
    this.schedule();
  }

  cancel(sample: SampleRecipient): void {
    this.waiting.delete(sample);
    if (this.waiting.size !== 0) return;
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private schedule(): void {
    if (this.reading || this.timer !== undefined || this.waiting.size === 0) return;
    this.timer = setTimeout(() => {
      this.sample();
    }, SAMPLE_INTERVAL_MS).unref();
  }

  private sample(): void {
    this.timer = undefined;
    this.reading = true;
    const recipients = [...this.waiting];
    this.waiting.clear();
    const candidates = Promise.resolve().then(this.readProcessIds);
    const finished = (): void => {
      this.reading = false;
      this.schedule();
    };
    void candidates.then(finished, finished);
    for (const recipient of recipients) recipient(candidates);
  }
}

const samplingByReader = new WeakMap<DarwinProcessIdsReader, DarwinRuntimeSamplingRounds>();

function samplingFor(read: DarwinProcessIdsReader): DarwinRuntimeSamplingRounds {
  const existing = samplingByReader.get(read);
  if (existing !== undefined) return existing;
  const sampling = new DarwinRuntimeSamplingRounds(read);
  samplingByReader.set(read, sampling);
  return sampling;
}

/** Observe one run's sampled live process count and sum of resident bytes, including shared pages per member. */
export class DarwinRuntimeResourceMonitor {
  private readonly stopSignal = new AbortController();
  private readonly sampling: DarwinRuntimeSamplingRounds;
  private pending: Promise<void> | undefined;
  private readonly sample: SampleRecipient = (candidates) => {
    this.pending = this.poll(candidates);
  };

  public constructor(private readonly options: MonitorOptions) {
    this.sampling = samplingFor(options.readProcessIds);
    this.sampling.request(this.sample);
  }

  /** Drain any current member request before its channel is used for the final sweep. */
  public stop(): Promise<void> {
    this.stopSignal.abort();
    this.sampling.cancel(this.sample);
    return this.pending ?? Promise.resolve();
  }

  private async poll(candidates: ReturnType<DarwinProcessIdsReader>): Promise<void> {
    const reason = await this.observe(candidates);
    if (this.stopSignal.signal.aborted) return;
    if (reason === undefined) this.sampling.request(this.sample);
    else await this.options.exhausted(reason);
  }

  private async observe(
    candidates: ReturnType<DarwinProcessIdsReader>,
  ): Promise<NativeRuntimeResourceLimitReason | undefined> {
    const { limits, membership, activityLog, runId } = this.options;
    try {
      const pids = await candidates;
      this.stopSignal.signal.throwIfAborted();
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
