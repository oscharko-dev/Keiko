import { describe, expect, it } from "vitest";

import { createCodingRunAdmission } from "./codingRunAdmission.js";

describe("coding run admission", () => {
  it("admits a task once across competing human and scheduled starts", () => {
    const admission = createCodingRunAdmission();
    const releaseHumanRun = admission.claim("task-1", "run-human");
    const releaseOtherRun = admission.claim("task-2", "run-other");

    expect(releaseHumanRun).toBeTypeOf("function");
    expect(releaseOtherRun).toBeTypeOf("function");
    expect(admission.claim("task-1", "run-wake")).toBeUndefined();
    expect(admission.claim("task-1", "run-human")).toBeUndefined();
    expect(admission.owner("task-1")).toBe("run-human");
    expect(admission.owner("task-2")).toBe("run-other");

    releaseHumanRun?.();

    expect(admission.claim("task-1", "run-wake")).toBeTypeOf("function");
    expect(admission.owner("task-1")).toBe("run-wake");
    expect(admission.owner("task-2")).toBe("run-other");
  });

  it("allows a repeated cleanup without releasing a later claim with the same IDs", () => {
    const admission = createCodingRunAdmission();
    const previous = admission.claim("task-1", "run-1");
    expect(previous).toBeTypeOf("function");
    previous?.();
    expect(admission.owner("task-1")).toBeUndefined();

    const current = admission.claim("task-1", "run-1");
    expect(current).toBeTypeOf("function");
    previous?.();
    expect(admission.owner("task-1")).toBe("run-1");

    current?.();
    expect(admission.owner("task-1")).toBeUndefined();
  });
});
