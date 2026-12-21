import { describe, expect, it } from "vitest";
import { validateCodingWorkbenchRuntimeSnapshot } from "./coding-workbench-runtime-api.js";

// ADR-0043 D23: `processGuardUnavailable` is a run-scoped marker, only ever `true` and only on a
// snapshot bound to a run that is not idle.
function withoutRunId(value: Record<string, unknown>): Record<string, unknown> {
  const { runId: _runId, ...rest } = value;
  return rest;
}

function snapshot(extra: Record<string, unknown>): Record<string, unknown> {
  return {
    schemaVersion: "1",
    state: "running",
    revision: 1,
    updatedAt: "2026-09-05T00:00:00.000Z",
    runId: "run-1",
    ...extra,
  };
}

describe("runtime snapshot processGuardUnavailable", () => {
  it("accepts true on a run-bound, non-idle snapshot", () => {
    expect(
      validateCodingWorkbenchRuntimeSnapshot(snapshot({ processGuardUnavailable: true })).ok,
    ).toBe(true);
  });

  it("accepts the snapshot without the marker", () => {
    expect(validateCodingWorkbenchRuntimeSnapshot(snapshot({})).ok).toBe(true);
  });

  it.each([
    ["false", snapshot({ processGuardUnavailable: false })],
    ["null", snapshot({ processGuardUnavailable: null })],
    ["true without a run id", withoutRunId(snapshot({ processGuardUnavailable: true }))],
    ["true on an idle snapshot", snapshot({ processGuardUnavailable: true, state: "idle" })],
  ])("refuses %s", (_name, value) => {
    expect(validateCodingWorkbenchRuntimeSnapshot(value)).toEqual({
      ok: false,
      errors: ["processGuardUnavailable must be true and bound to a run"],
    });
  });
});
