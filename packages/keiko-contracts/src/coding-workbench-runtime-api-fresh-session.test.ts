import { describe, expect, it } from "vitest";
import {
  CODING_WORKBENCH_FRESH_SESSION_REASONS,
  CODING_WORKBENCH_RETRY_UNAVAILABLE_REASONS,
  lastAllowedCodingRunMode,
  validateCodingWorkbenchRuntimeSnapshot,
} from "./coding-workbench-runtime-api.js";

function snapshot(extra: Record<string, unknown>): Record<string, unknown> {
  return {
    schemaVersion: "1",
    state: "running",
    revision: 1,
    updatedAt: "2026-12-14T00:00:00.000Z",
    runId: "run-1",
    ...extra,
  };
}

// Lab 2026-12-14: a follow-up that started a fresh session says why, as one closed class.
describe("runtime snapshot fresh-session reason", () => {
  it.each(CODING_WORKBENCH_FRESH_SESSION_REASONS)("accepts %s", (reason) => {
    expect(
      validateCodingWorkbenchRuntimeSnapshot(snapshot({ freshSessionReason: reason })).ok,
    ).toBe(true);
  });

  it("accepts a snapshot without one", () => {
    expect(validateCodingWorkbenchRuntimeSnapshot(snapshot({})).ok).toBe(true);
  });

  it.each(["no-retained-state", "", 1, null, "Previous-Session-Not-Kept"])(
    "refuses a reason outside the closed vocabulary (%s)",
    (reason) => {
      const result = validateCodingWorkbenchRuntimeSnapshot(
        snapshot({ freshSessionReason: reason }),
      );
      expect(result.ok).toBe(false);
    },
  );
});

// #4698 review: a run that cannot be retried says why, as one closed class.
describe("runtime snapshot retry-unavailable reason", () => {
  it.each(CODING_WORKBENCH_RETRY_UNAVAILABLE_REASONS)("accepts %s", (reason) => {
    expect(validateCodingWorkbenchRuntimeSnapshot(snapshot({ retryUnavailable: reason })).ok).toBe(
      true,
    );
  });

  it.each(["unreadable", "", 1, null])("refuses a reason outside the vocabulary (%s)", (reason) => {
    expect(validateCodingWorkbenchRuntimeSnapshot(snapshot({ retryUnavailable: reason })).ok).toBe(
      false,
    );
  });
});

// #4698 lab audit: the mode a run was last allowed is one of the three modes.
describe("runtime snapshot allowed mode", () => {
  it("accepts a mode and refuses anything else", () => {
    expect(
      validateCodingWorkbenchRuntimeSnapshot(snapshot({ allowedMode: "governed-assist" })).ok,
    ).toBe(true);
    expect(validateCodingWorkbenchRuntimeSnapshot(snapshot({ allowedMode: "root" })).ok).toBe(
      false,
    );
  });

  // #4698 review: a run recorded before its granted mode was proves none, so it gets the narrowest.
  it("reads the recorded mode, else the narrowest mode for a run recorded before it", () => {
    expect(lastAllowedCodingRunMode({ allowedMode: "supervised-coding" })).toBe(
      "supervised-coding",
    );
    expect(lastAllowedCodingRunMode({})).toBe("governed-assist");
  });
});
