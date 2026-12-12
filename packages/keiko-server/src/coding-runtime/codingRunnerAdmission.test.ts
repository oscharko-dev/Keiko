import { describe, expect, it } from "vitest";
import type { ServerLogEvent } from "@oscharko-dev/keiko-activity-log";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../../tests/support/activity-log-proof.js";
import { CodingRunnerAdmission, type ReleaseRunnerAdmission } from "./codingRunnerAdmission.js";

function fixture(
  maxConcurrent = 2,
  maxConcurrentPerRun = 1,
): {
  readonly admission: CodingRunnerAdmission;
  readonly lines: ServerLogEvent[];
} {
  const lines: ServerLogEvent[] = [];
  const admission = new CodingRunnerAdmission({
    runner: "command",
    maxConcurrent,
    maxConcurrentPerRun,
    activityLog: { write: (event): void => void lines.push(event) },
  });
  return { admission, lines };
}

async function admit(
  admission: CodingRunnerAdmission,
  runId: string,
): Promise<ReleaseRunnerAdmission> {
  const outcome = await admission.acquire({ runId });
  if (outcome.kind !== "admitted") throw new Error("Expected admission.");
  return outcome.release;
}

describe("shared Coding runner admission", () => {
  it("uses free capacity for another run while an earlier same-run request waits", async () => {
    const { admission, lines } = fixture();
    const stop = new AbortController();
    const releaseFirst = await admit(admission, "coding-run-1");
    const queued = admission.acquire({ runId: "coding-run-1" }, stop.signal);
    const releaseOther = await admit(admission, "coding-run-2");
    stop.abort();
    await expect(queued).resolves.toEqual({ kind: "cancelled" });
    releaseFirst();
    releaseOther();
    expect(lines.map((line) => [line.correlationId, line.extra?.state])).toEqual([
      ["coding-run-1", "admitted"],
      ["coding-run-1", "queued"],
      ["coding-run-2", "admitted"],
      ["coding-run-1", "cancelled"],
    ]);
    for (const line of lines) {
      expectActivityLogProof(
        "coding-runtime.runner.admission.line",
        formatActivityLogProofLine(line),
      );
    }
    expect(lines.at(-1)).toMatchObject({
      op: "coding-runtime.runner.admission",
      correlationId: "coding-run-1",
      extra: { runner: "command", state: "cancelled", runningCount: 2, waitingCount: 0 },
    });
  });

  it("hands a released place to the least served run before issuing another to the busy run", async () => {
    const { admission, lines } = fixture(2, 2);
    const releaseFirst = await admit(admission, "coding-run-1");
    const releaseSecond = await admit(admission, "coding-run-1");
    const busy = admit(admission, "coding-run-1");
    const independent = admit(admission, "coding-run-2");
    releaseFirst();
    releaseFirst();
    expect(lines.at(-1)).toMatchObject({
      correlationId: "coding-run-2",
      extra: { state: "admitted" },
    });
    (await independent)();
    (await busy)();
    releaseSecond();
  });

  it("bounds and removes one run's waiters without taking the next run's capacity", async () => {
    const { admission } = fixture();
    const releaseFirst = await admit(admission, "coding-run-1");
    const controllers = Array.from({ length: 64 }, () => new AbortController());
    const queued = controllers.map(({ signal }) =>
      admission.acquire({ runId: "coding-run-1" }, signal),
    );
    await expect(admission.acquire({ runId: "coding-run-1" })).resolves.toEqual({
      kind: "queue-full",
    });
    const releaseOther = await admit(admission, "coding-run-2");
    for (const controller of controllers) controller.abort();
    expect(await Promise.all(queued)).toEqual(controllers.map(() => ({ kind: "cancelled" })));
    releaseFirst();
    releaseOther();
  });
});
