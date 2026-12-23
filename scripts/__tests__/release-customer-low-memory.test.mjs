import { describe, expect, it } from "vitest";
import {
  admissionFacts,
  FREE,
  isGoingOn,
  memoryDefect,
} from "../testing/release-lab/customer-low-memory.mjs";
import { customerProfile } from "../testing/release-lab/customer-receipts.mjs";

const OP = "coding-runtime.host-memory-admission";
const line = (correlationId, extra) => ({ op: OP, correlationId, extra });

describe("runs with little memory", () => {
  it("does not take an unread state for a run that goes on", () => {
    expect(["running", "unread", "succeeded"].map(isGoingOn)).toEqual([true, false, false]);
  });

  it("reads one run's own admission from the Activity Log", () => {
    const lines = [
      line("run-a", { state: "queued", reason: "memory-pressure" }),
      line("run-b", { state: "admitted", waitedMs: 7, holdEnded: false }),
      line("run-a", { state: "admitted", waitedMs: 60_000, holdEnded: true }),
    ];
    expect(admissionFacts(lines, "run-a")).toEqual({
      held: "memory-pressure",
      admitted: true,
      waitedMs: 60_000,
      holdEnded: true,
    });
    expect(admissionFacts(lines.slice(0, 1), "run-a")).toMatchObject({ admitted: false });
  });

  it("names a held start, a late one, one with room enough and a run that did not finish", () => {
    const good = { reached: true, admitted: true, waitedMs: 0, state: "succeeded" };
    const judge = (way, facts) => memoryDefect(way, { ...good, ...facts });
    for (const way of Object.keys(FREE)) expect(judge(way, {})).toBeUndefined();
    expect(judge("half-gib", { waitedMs: 60_500 })).toBeUndefined();
    expect(judge("two-gib", { waitedMs: 60_500 })).toBe("start-held-with-room");
    expect(judge("half-gib", { waitedMs: 90_000 })).toBe("start-held-too-long");
    expect(judge("half-gib", { admitted: false, held: "memory-pressure" })).toBe("start-held");
    expect(judge("half-gib", { held: "memory-pressure", waitedMs: undefined })).toBe(
      "not-measured",
    );
    expect(judge("half-gib", { admitted: false })).toBe("not-measured");
    expect(judge("during-run", { overlapped: false })).toBe("not-measured");
    expect(judge("half-gib", { keikoAnswers: false })).toBe("keiko-lost");
    expect(judge("during-run", { state: "failed" })).toBe("run-failed");
    expect(judge("two-gib", { reached: false })).toBe("not-measured");
  });

  it("keeps the published version, which holds a start without end, as the control", () => {
    expect(customerProfile("workbench-little-memory")).toMatchObject({
      negative: { version: "1.7.2", verdict: "start-held" },
      positive: "starts-with-little-memory",
    });
  });
});
