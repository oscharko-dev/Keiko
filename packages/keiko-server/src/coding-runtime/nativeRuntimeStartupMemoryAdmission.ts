import { MAX_PARALLEL_SESSION_LIMIT } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { correlationIdOrUnknown } from "../correlation.js";
import type { CodingRuntimeStartupObservation } from "./codingRuntimeManager.js";

const POLL_INTERVAL_MS = 1_000;
const WAIT_REASONS = ["memory-pressure", "in-flight-starts", "observation-unavailable"] as const;
type WaitReason = (typeof WAIT_REASONS)[number];

const STARTUP_MEMORY_ADMISSION_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-runtime.host-memory-admission",
  category: "process",
  owner: "keiko-server",
  emitter: "coding-runtime.nativeRuntimeStartupMemoryAdmission.record",
  fields: {
    state: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["queued", "admitted", "cancelled"],
    },
    reason: { type: "string", dataClass: "closed-enum", required: false, values: WAIT_REASONS },
    startingCount: { type: "integer", dataClass: "count", required: true },
    waitingCount: { type: "integer", dataClass: "count", required: true },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["coding-runtime-runner-admission"],
  proofIds: ["coding-runtime.host-memory-admission.line"],
  releaseImpact: "patch",
});

type ReleaseRuntimeStartupMemory = () => void;

export interface RuntimeStartupMemoryAdmission {
  /** The reservation ends when the start settles. The OS then accounts for any live tree. */
  acquire(
    runId: string,
    signal: AbortSignal,
    observation?: CodingRuntimeStartupObservation,
  ): Promise<ReleaseRuntimeStartupMemory | undefined>;
  waitingReason?(observation: CodingRuntimeStartupObservation): WaitReason | undefined;
}

interface StartupMemoryAdmissionOptions {
  readonly physicalBytes: number;
  readonly availableBytes: () => number;
  readonly activityLog: ServerLogSink;
}

interface StartupWaiter {
  readonly runId: string;
  readonly observation: CodingRuntimeStartupObservation | undefined;
  readonly settle: (release?: ReleaseRuntimeStartupMemory) => void;
  reason?: WaitReason;
}

interface StartupMemoryBudget {
  readonly headroomBytes: number;
  readonly reservationBytes: number;
}

function startupMemoryBudget(physicalBytes: number): StartupMemoryBudget | undefined {
  if (!Number.isSafeInteger(physicalBytes) || physicalBytes <= 0) return undefined;
  const headroomBytes = Math.ceil(physicalBytes / 4);
  const reservationBytes = Math.floor((physicalBytes - headroomBytes) / MAX_PARALLEL_SESSION_LIMIT);
  return reservationBytes > 0 ? { headroomBytes, reservationBytes } : undefined;
}

/** One host samples OS-available memory and starts waiting runs in admission order. */
export class NativeRuntimeStartupMemoryAdmission implements RuntimeStartupMemoryAdmission {
  private readonly budget: StartupMemoryBudget | undefined;
  private readonly waiters = new Set<StartupWaiter>();
  private starting = 0;
  private pollTimer: NodeJS.Timeout | undefined;

  public constructor(private readonly options: StartupMemoryAdmissionOptions) {
    this.budget = startupMemoryBudget(options.physicalBytes);
  }

  public acquire(
    runId: string,
    signal: AbortSignal,
    observation?: CodingRuntimeStartupObservation,
  ): Promise<ReleaseRuntimeStartupMemory | undefined> {
    if (signal.aborted) {
      this.record(runId, "cancelled");
      return Promise.resolve(undefined);
    }
    return new Promise((resolve) => {
      const onAbort = (): void => {
        waiter.settle();
        this.record(runId, "cancelled");
        this.drain();
      };
      const waiter: StartupWaiter = {
        runId,
        observation,
        settle: (release): void => {
          signal.removeEventListener("abort", onAbort);
          this.waiters.delete(waiter);
          resolve(release);
        },
      };
      signal.addEventListener("abort", onAbort, { once: true });
      this.waiters.add(waiter);
      this.drain();
    });
  }

  public waitingReason({
    ownerId,
    requestId,
  }: CodingRuntimeStartupObservation): WaitReason | undefined {
    const matches = [...this.waiters].filter(
      ({ observation }) => observation?.ownerId === ownerId && observation.requestId === requestId,
    );
    return matches.length === 1 ? matches[0]?.reason : undefined;
  }

  private drain(): void {
    clearTimeout(this.pollTimer);
    this.pollTimer = undefined;
    if (this.waiters.size === 0) return;
    const recordQueued = (waiter: StartupWaiter, reason: WaitReason): void => {
      if (waiter.reason === reason) return;
      waiter.reason = reason;
      this.record(waiter.runId, "queued", reason);
    };
    let availableBytes = 0;
    try {
      availableBytes = this.options.availableBytes();
    } catch {
      for (const waiter of this.waiters) recordQueued(waiter, "observation-unavailable");
    }
    for (const waiter of this.waiters) {
      const reason = this.waitReason(availableBytes);
      if (reason === undefined) this.admit(waiter);
      else recordQueued(waiter, reason);
    }
    if (this.waiters.size !== 0) {
      this.pollTimer = setTimeout(() => {
        this.drain();
      }, POLL_INTERVAL_MS).unref();
    }
  }

  private waitReason(availableBytes: number): WaitReason | undefined {
    const budget = this.budget;
    if (budget === undefined || !Number.isSafeInteger(availableBytes) || availableBytes <= 0)
      return "observation-unavailable";
    const requiredBytes = budget.headroomBytes + budget.reservationBytes;
    if (availableBytes < requiredBytes) return "memory-pressure";
    if (availableBytes < requiredBytes + this.starting * budget.reservationBytes)
      return "in-flight-starts";
    return undefined;
  }

  private admit(waiter: StartupWaiter): void {
    this.starting += 1;
    let released = false;
    waiter.settle((): void => {
      if (released) return;
      released = true;
      this.starting -= 1;
      this.drain();
    });
    this.record(waiter.runId, "admitted");
  }

  private record(
    runId: string,
    state: "queued" | "admitted" | "cancelled",
    reason?: WaitReason,
  ): void {
    this.options.activityLog.write(
      activityLogEvent(
        STARTUP_MEMORY_ADMISSION_OPERATION,
        { correlationId: correlationIdOrUnknown(runId) },
        {
          state,
          startingCount: this.starting,
          waitingCount: this.waiters.size,
          ...(reason === undefined ? {} : { reason }),
        },
      ),
    );
  }
}
