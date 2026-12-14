import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { correlationIdOrUnknown } from "../correlation.js";

const CODING_RUNNER_ADMISSION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-runtime.runner.admission",
  owner: "keiko-server",
  category: "process",
  emitter: "coding-runtime.codingRunnerAdmission.CodingRunnerAdmission",
  fields: {
    runner: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["command", "verification"],
    },
    state: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["queued", "admitted", "cancelled", "queue-full"],
    },
    runningCount: { type: "integer", dataClass: "count", required: true },
    waitingCount: { type: "integer", dataClass: "count", required: true },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["coding-runtime-runner-admission"],
  proofIds: ["coding-runtime.runner.admission.line"],
  releaseImpact: "patch",
});

// Bound the allocations held by queued work independently of the Workbench configuration.
const MAX_WAITING_PER_RUN = 64;
const MAX_WAITING = 1_024;

export type ReleaseRunnerAdmission = () => void;

export interface CodingRunnerOwner {
  readonly runId: string;
  readonly correlationId?: string | undefined;
}

type CodingRunnerAdmissionResult =
  | { readonly kind: "admitted"; readonly release: ReleaseRunnerAdmission }
  | { readonly kind: "cancelled" | "queue-full" };

type CodingRunnerAdmissionState = CodingRunnerAdmissionResult["kind"] | "queued";

interface Waiter {
  readonly runId: string;
  readonly grant: () => void;
}

interface CodingRunnerAdmissionOptions {
  readonly runner: "command" | "verification";
  readonly maxConcurrent: number;
  readonly maxConcurrentPerRun: number;
  readonly activityLog: ServerLogSink;
}

/** Keeps one process ceiling while sharing newly available work with the least served run. */
export class CodingRunnerAdmission {
  private running = 0;
  private readonly runningByRun = new Map<string, number>();
  private readonly waiters: Waiter[] = [];

  public constructor(private readonly options: CodingRunnerAdmissionOptions) {}

  /** Existing manual runner entry points retain their immediate capacity check. */
  public tryAcquire(): ReleaseRunnerAdmission | undefined {
    return this.atCapacity() ? undefined : this.reserve();
  }

  public atCapacity(): boolean {
    return this.running >= this.options.maxConcurrent;
  }

  public acquire(
    owner: CodingRunnerOwner,
    signal?: AbortSignal,
  ): Promise<CodingRunnerAdmissionResult> {
    if (signal?.aborted === true) return Promise.resolve(this.refuse(owner, "cancelled"));
    if (this.canAdmit(owner.runId)) return Promise.resolve(this.admit(owner));
    if (this.queueIsFull(owner.runId)) return Promise.resolve(this.refuse(owner, "queue-full"));
    return new Promise((resolve) => {
      const onAbort = (): void => {
        signal?.removeEventListener("abort", onAbort);
        this.waiters.splice(this.waiters.indexOf(waiter), 1);
        resolve(this.refuse(owner, "cancelled"));
      };
      const waiter: Waiter = {
        runId: owner.runId,
        grant: (): void => {
          signal?.removeEventListener("abort", onAbort);
          resolve(this.admit(owner));
        },
      };
      this.waiters.push(waiter);
      signal?.addEventListener("abort", onAbort, { once: true });
      this.observe(owner, "queued");
    });
  }

  private canAdmit(runId: string): boolean {
    return (
      this.running < this.options.maxConcurrent &&
      this.runningFor(runId) < this.options.maxConcurrentPerRun
    );
  }

  private runningFor(runId: string): number {
    return this.runningByRun.get(runId) ?? 0;
  }

  private queueIsFull(runId: string): boolean {
    if (this.waiters.length >= MAX_WAITING) return true;
    return this.waiters.filter((waiter) => waiter.runId === runId).length >= MAX_WAITING_PER_RUN;
  }

  private admit(owner: CodingRunnerOwner): CodingRunnerAdmissionResult {
    const release = this.reserve(owner.runId);
    this.observe(owner, "admitted");
    return { kind: "admitted", release };
  }

  private refuse(
    owner: CodingRunnerOwner,
    kind: "cancelled" | "queue-full",
  ): CodingRunnerAdmissionResult {
    this.observe(owner, kind);
    return { kind };
  }

  private reserve(runId?: string): ReleaseRunnerAdmission {
    this.running += 1;
    if (runId !== undefined) this.runningByRun.set(runId, this.runningFor(runId) + 1);
    let released = false;
    return (): void => {
      if (released) return;
      released = true;
      this.running -= 1;
      if (runId !== undefined) {
        const remaining = this.runningFor(runId) - 1;
        if (remaining === 0) this.runningByRun.delete(runId);
        else this.runningByRun.set(runId, remaining);
      }
      this.drain();
    };
  }

  private drain(): void {
    while (this.running < this.options.maxConcurrent) {
      const index = this.leastServedWaiter();
      if (index === undefined) return;
      const [waiter] = this.waiters.splice(index, 1);
      waiter?.grant();
    }
  }

  private leastServedWaiter(): number | undefined {
    let selected: number | undefined;
    let minimum = this.options.maxConcurrentPerRun;
    for (const [index, waiter] of this.waiters.entries()) {
      const running = this.runningFor(waiter.runId);
      if (running >= minimum) continue;
      selected = index;
      minimum = running;
    }
    return selected;
  }

  private observe(owner: CodingRunnerOwner, state: CodingRunnerAdmissionState): void {
    this.options.activityLog.write(
      activityLogEvent(
        CODING_RUNNER_ADMISSION,
        { correlationId: correlationIdOrUnknown(owner.correlationId ?? owner.runId) },
        {
          runner: this.options.runner,
          state,
          runningCount: this.running,
          waitingCount: this.waiters.length,
        },
      ),
    );
  }
}
