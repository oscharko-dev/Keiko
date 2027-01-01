import { MAX_PARALLEL_SESSION_LIMIT } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { correlationIdOrUnknown } from "../correlation.js";
import type { CodingRuntimeStartupObservation } from "./codingRuntimeManager.js";
import type { HostMemoryPressure } from "./hostMemoryPressure.js";

const POLL_INTERVAL_MS = 1_000;
/**
 * No start waits without end for a byte budget (#4936). When nothing else is starting, a run goes
 * ahead after this long, however little memory is free: the person asked for it, and the operating
 * system pages. Runs starting at the same moment still follow each other. Only an operating system
 * that itself calls its memory critical, as macOS can, holds a start for longer.
 */
export const LONGEST_MEMORY_HOLD_MS = 60_000;
const WAIT_REASONS = [
  "memory-pressure",
  "os-memory-pressure",
  "in-flight-starts",
  "observation-unavailable",
] as const;
type WaitReason = (typeof WAIT_REASONS)[number];
type PressureReading = HostMemoryPressure | "unknown";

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
    pressure: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["normal", "pressured", "critical", "unknown"],
    },
    waitedMs: { type: "integer", dataClass: "duration", required: false },
    holdEnded: { type: "boolean", dataClass: "closed-enum", required: false },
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
  /**
   * The OS's own judgement, where it has one: warn or critical holds a start, and normal lets a
   * single start go ahead. macOS keeps little memory unused even when it is not short, so there the
   * byte budget alone held a run without end. An unreadable level leaves the decision to the budget.
   */
  readonly pressure?: () => HostMemoryPressure | undefined;
  /** A Windows warning can hold a start. Its absence never overrides the byte checks. */
  readonly warning?: (intervalMs: number) => Promise<"pressured" | "unknown" | undefined>;
  readonly activityLog: ServerLogSink;
}

interface StartupWaiter {
  readonly runId: string;
  readonly observation: CodingRuntimeStartupObservation | undefined;
  readonly settle: (release?: ReleaseRuntimeStartupMemory) => void;
  readonly since: number;
  reason?: WaitReason;
}

export interface StartupMemoryBudget {
  readonly headroomBytes: number;
  readonly reservationBytes: number;
}

const GIB = 1024 ** 3;
/** The host keeps at most this much free beside runs that start together, whatever its size. */
export const HOST_HEADROOM_CAP_BYTES = 2 * GIB;
/** One native runtime start reserves at most this much while it starts. */
export const RUN_START_RESERVATION_CAP_BYTES = GIB;

/**
 * Proportional shares bound small hosts; absolute caps bound large ones. 1.7.0 asked a quarter of
 * physical memory plus a sixteenth of the rest for every start, also the first: 38 GiB on a 128 GiB
 * Mac and 4.75 GiB on 16 GiB, so a single run waited without end on a host that was not short.
 * The 1 GiB per start is a conservative estimate for one OpenCode runtime start, not a measurement.
 */
export function startupMemoryBudget(physicalBytes: number): StartupMemoryBudget | undefined {
  if (!Number.isSafeInteger(physicalBytes) || physicalBytes <= 0) return undefined;
  const headroomBytes = Math.min(Math.ceil(physicalBytes / 4), HOST_HEADROOM_CAP_BYTES);
  const reservationBytes = Math.min(
    Math.floor((physicalBytes - headroomBytes) / MAX_PARALLEL_SESSION_LIMIT),
    RUN_START_RESERVATION_CAP_BYTES,
  );
  return reservationBytes > 0 ? { headroomBytes, reservationBytes } : undefined;
}

/**
 * What holds a run while nothing else is starting. It needs its own share only: the headroom keeps
 * room beside several runs that start together. A single run that had to find 3 GiB free waited
 * without end on an ordinary Windows computer with a few programs open (#4936).
 */
function singleStartWait(
  availableBytes: number,
  budget: StartupMemoryBudget,
  pressure: PressureReading,
): WaitReason | undefined {
  if (pressure === "normal") return undefined;
  if (underPressure(pressure)) return "os-memory-pressure";
  if (availableBytes < budget.reservationBytes) return "memory-pressure";
  return undefined;
}

function underPressure(pressure: PressureReading): boolean {
  return pressure === "pressured" || pressure === "critical";
}

/** One host samples OS-available memory and starts waiting runs in admission order. */
export class NativeRuntimeStartupMemoryAdmission implements RuntimeStartupMemoryAdmission {
  private readonly budget: StartupMemoryBudget | undefined;
  private readonly waiters = new Set<StartupWaiter>();
  private starting = 0;
  private pollTimer: NodeJS.Timeout | undefined;
  /** What the OS said in the current drain, for its log lines; undefined when nobody asked. */
  private pressureReading: PressureReading | undefined;
  private readingWarning = false;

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
        since: performance.now(),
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
    if (this.waiters.size === 0 || this.readingWarning) return;
    if (this.options.warning === undefined) {
      this.evaluate(this.pressureOnce());
      return;
    }
    // A query must leave Stop and other windows responsive. All arrivals share this read.
    this.readingWarning = true;
    const complete = (warning: "pressured" | "unknown" | undefined): void => {
      this.readingWarning = false;
      if (this.waiters.size === 0) return;
      this.pressureReading = warning;
      this.evaluate(() => warning ?? "unknown");
    };
    // A refused system executable has the same closed evidence as a failed read.
    void this.options.warning(LONGEST_MEMORY_HOLD_MS).then(complete, () => {
      complete("unknown");
    });
  }

  private evaluate(pressure: () => PressureReading): void {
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
      const reason = this.waitReason(availableBytes, pressure);
      if (reason === undefined) this.admit(waiter);
      else if (this.holdEnded(waiter, pressure)) this.admit(waiter, true);
      else recordQueued(waiter, reason);
    }
    if (this.waiters.size !== 0) {
      this.pollTimer = setTimeout(() => {
        this.drain();
      }, POLL_INTERVAL_MS).unref();
    }
  }

  /** Reads the OS pressure at most once per drain, and only when the answer can change the outcome. */
  private pressureOnce(): () => PressureReading {
    this.pressureReading = undefined;
    const { pressure } = this.options;
    if (pressure === undefined) return () => "unknown";
    return () => (this.pressureReading ??= pressure() ?? "unknown");
  }

  private waitReason(
    availableBytes: number,
    pressure: () => PressureReading,
  ): WaitReason | undefined {
    const budget = this.budget;
    if (budget === undefined || !Number.isSafeInteger(availableBytes) || availableBytes <= 0)
      return "observation-unavailable";
    if (this.starting === 0) return singleStartWait(availableBytes, budget, pressure());
    const requiredBytes = budget.headroomBytes + (this.starting + 1) * budget.reservationBytes;
    if (availableBytes < requiredBytes) return "in-flight-starts";
    return underPressure(pressure()) ? "os-memory-pressure" : undefined;
  }

  private holdEnded({ since }: StartupWaiter, pressure: () => PressureReading): boolean {
    return (
      this.starting === 0 &&
      performance.now() - since >= LONGEST_MEMORY_HOLD_MS &&
      pressure() !== "critical"
    );
  }

  private admit(waiter: StartupWaiter, holdEnded = false): void {
    this.starting += 1;
    let released = false;
    waiter.settle((): void => {
      if (released) return;
      released = true;
      this.starting -= 1;
      this.drain();
    });
    this.record(waiter.runId, "admitted", undefined, {
      waitedMs: Math.max(0, Math.round(performance.now() - waiter.since)),
      holdEnded,
    });
  }

  private record(
    runId: string,
    state: "queued" | "admitted" | "cancelled",
    reason?: WaitReason,
    admission?: { readonly waitedMs: number; readonly holdEnded: boolean },
  ): void {
    const pressure = state === "cancelled" ? undefined : this.pressureReading;
    this.options.activityLog.write(
      activityLogEvent(
        STARTUP_MEMORY_ADMISSION_OPERATION,
        { correlationId: correlationIdOrUnknown(runId) },
        {
          state,
          startingCount: this.starting,
          waitingCount: this.waiters.size,
          ...(reason === undefined ? {} : { reason }),
          ...(pressure === undefined ? {} : { pressure }),
          ...admission,
        },
      ),
    );
  }
}
