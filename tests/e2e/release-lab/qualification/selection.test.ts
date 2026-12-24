import { expect, it } from "vitest";
import {
  execution,
  reconcile,
} from "../../../../scripts/testing/release-lab/qualification/selection.mjs";

interface Attempt {
  status: string;
  retry: number;
  errors: string[];
  workerIndex: number;
}
interface TestRecord {
  projectId: string;
  projectName: string;
  expectedStatus: string;
  status: string;
  results: Attempt[];
}
interface Variant {
  id: string;
  file: string;
  title: string;
  line: number;
  column: number;
  ok: boolean;
  tests: TestRecord[];
  test: TestRecord;
  result: Attempt;
}
interface Report {
  errors: string[];
  suites: { title: string; specs: Variant[] }[];
  stats: { expected: number; skipped: number; flaky: number; unexpected: number };
}
function variant(id: string): Variant {
  const result = { status: "passed", retry: 0, errors: [] as string[], workerIndex: 0 };
  const test = {
    projectId: "chromium",
    projectName: "chromium",
    expectedStatus: "passed",
    status: "expected",
    results: [result],
  };
  return {
    id,
    file: "selection.spec.ts",
    title: "variant " + id,
    line: 1,
    column: 1,
    ok: true,
    tests: [test],
    test,
    result,
  };
}
function report(...specs: Variant[]): Report {
  return {
    errors: [] as string[],
    suites: [{ title: "file", specs }],
    stats: { expected: specs.length, skipped: 0, flaky: 0, unexpected: 0 },
  };
}
function run(...specs: Variant[]): {
  all: Report;
  selected: Report;
  report: Report;
  exitCode: number;
} {
  const all = report(variant("a"), variant("b"));
  return { all, selected: structuredClone(all), report: report(...specs), exitCode: 0 };
}

it("LAB-0383 accepts two selected successes and rejects a selected skip beside a pass", () => {
  const skipped = variant("b");
  expect(reconcile(run(variant("a"), skipped)).success).toBe(true);
  skipped.test.status = "skipped";
  skipped.result.status = "skipped";
  expect(reconcile(run(variant("a"), skipped)).success).toBe(false);
});

const mutations: Record<string, (row: Variant) => void> = {
  "different project": (row) => {
    row.test.projectName = "firefox";
  },
  "different location": (row) => {
    row.line++;
  },
  "expected failure": (row) => {
    row.test.expectedStatus = "failed";
    row.result.status = "failed";
  },
  flaky: (row) => {
    row.test.status = "flaky";
  },
  "failed assertion": (row) => {
    row.result.errors.push("assertion");
  },
  unscheduled: (row) => {
    row.result.workerIndex = -1;
  },
  skipped: (row) => {
    row.result.status = "skipped";
  },
  retry: (row) => {
    row.result.retry = 1;
  },
  "two attempts": (row) => {
    row.test.results.push(row.result);
  },
  "absent attempt": (row) => {
    row.test.results.length = 0;
  },
  "failed spec": (row) => {
    row.ok = false;
  },
};
it.each(Object.keys(mutations))("refuses a nominally green %s", (kind) => {
  const b = variant("b");
  mutations[kind]?.(b);
  expect(reconcile(run(variant("a"), b)).success).toBe(false);
});
it("requires identical membership and a clean worker exit", () => {
  const a = variant("a");
  const b = variant("b");
  expect(reconcile(run(a)).success).toBe(false);
  expect(reconcile(run(a, b, variant("c"))).success).toBe(false);
  expect(reconcile({ ...run(a, b), exitCode: 1 }).success).toBe(false);
  expect(() => reconcile(run(a, a))).toThrow(/duplicate/u);
  expect(() => reconcile(run())).toThrow(/empty/u);
  const global = run(a, b);
  global.report.errors.push("setup");
  expect(() => reconcile(global)).toThrow(/global/u);
});

function catalogue(status: string): object {
  return {
    journeys: [
      { id: "J01", status, cases: [{ spec: "selection.spec.ts", title: "variant ${id}" }] },
    ],
  };
}
it("LAB-0133 treats a grep subset as selected success without complete coverage", () => {
  const full = run(variant("a"), variant("b"));
  expect(execution(catalogue("covered"), full).complete).toBe(true);
  const subset = { ...full, selected: report(variant("a")), report: report(variant("a")) };
  expect(execution(catalogue("covered"), subset)).toMatchObject({ success: true, complete: false });
  for (const status of ["gap", "partial"])
    expect(execution(catalogue(status), full).complete).toBe(false);
  expect(execution({ journeys: [] }, full).complete).toBe(false);
});
