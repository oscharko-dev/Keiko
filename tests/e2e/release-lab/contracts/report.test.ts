import { afterEach, describe, expect, it, vi } from "vitest";
import { report } from "../../../../scripts/testing/release-lab/contracts/audit.mjs";

interface Control {
  readonly name: string;
  readonly accepted: boolean;
  readonly problems: readonly string[];
}

function run(
  controls: readonly Control[],
  problems: readonly string[] = [],
): { readonly out: string; readonly err: string; readonly exitCode: unknown } {
  const out = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  const err = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  report({ reviewedSourceControls: () => controls }, () => ({
    obligations: 3,
    trackedHigh: ["known-defect"],
    problems: [...problems],
  }));
  const text = (calls: readonly (readonly unknown[])[]): string =>
    calls.map(([chunk]) => String(chunk)).join("");
  return { out: text(out.mock.calls), err: text(err.mock.calls), exitCode: process.exitCode };
}

describe("feature contract audit report", () => {
  const before = process.exitCode;

  afterEach(() => {
    process.exitCode = before;
    vi.restoreAllMocks();
  });

  it("passes and lists tracked defects when the inventory and controls agree", () => {
    const result = run([
      { name: "good", accepted: true, problems: [] },
      { name: "bad", accepted: false, problems: ["refused"] },
    ]);

    expect(result.out).toContain("TRACKED known-defect");
    expect(result.out).toContain("PASS reviewed 3 obligations, 0 problems");
    expect(result.err).toBe("");
    expect(result.exitCode).toBe(before);
  });

  it("fails on an inventory problem", () => {
    const result = run([], ["missing proof"]);

    expect(result.err).toContain("FAIL missing proof");
    expect(result.out).toContain("FAIL reviewed 3 obligations, 1 problems");
    expect(result.exitCode).toBe(1);
  });

  it.each([
    { name: "accepts bad evidence", accepted: false, problems: [] },
    { name: "refuses good evidence", accepted: true, problems: ["refused"] },
  ])("fails when a checker control $name", (control) => {
    const result = run([control]);

    expect(result.err).toContain(`checker control "${control.name}" gave the wrong verdict`);
    expect(result.exitCode).toBe(1);
  });
});
