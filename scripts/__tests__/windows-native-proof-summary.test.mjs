import { describe, expect, it } from "vitest";
import {
  LISTED,
  caseNumber,
  listedFor,
  proofSummary,
} from "../testing/windows-native-proof-summary.mjs";

const SUITE = "a.real.test.ts";
const file = (cases, name = SUITE) => ({
  name: `D:\\a\\repo\\${name}`.replaceAll("\\", "/"),
  assertionResults: cases.map(([fullName, status]) => ({ fullName, status })),
});
const listed = (names) => ({ [SUITE]: names.map((name) => caseNumber(SUITE, name)) });
const summary = (cases, known = []) => proofSummary({ testResults: [file(cases)] }, listed(known));
const number = (name) => caseNumber(SUITE, name);

describe("the verdict of the Windows proof run", () => {
  it("passes a run whose listed cases are skipped, and counts them", () => {
    const result = summary(
      [
        ["works", "passed"],
        ["sandbox", "skipped"],
        ["elsewhere", "skipped"],
      ],
      ["sandbox", "elsewhere"],
    );
    expect(result.ok).toBe(true);
    expect(result.lines).toEqual(["failed=0 passed=1 listed=2", "PASS"]);
  });

  it.each([
    ["a failed case", [["works", "failed"]], []],
    ["a failed case that is listed", [["works", "failed"]], ["works"]],
    ["an unlisted case that did not run", [["works", "skipped"]], []],
    ["a listed case that now passes", [["works", "passed"]], ["works"]],
    [
      "a listed case that is twice in the report",
      [
        ["works", "skipped"],
        ["works", "skipped"],
      ],
      ["works"],
    ],
  ])("fails on %s", (_what, cases, known) => {
    const result = summary([["other", "passed"], ...cases], known);
    expect(result.ok).toBe(false);
    expect(result.lines).toContain(`fail ${number("works")}`);
  });

  it("fails when a listed case is missing from its suite, or a suite ran nothing", () => {
    expect(summary([["other", "passed"]], ["gone"]).ok).toBe(false);
    expect(summary([]).ok).toBe(false);
  });

  it("fails when a suite with listed cases is not in the report", () => {
    const result = proofSummary(
      { testResults: [file([["works", "passed"]], "other.real.test.ts")] },
      listed(["gone"]),
    );
    expect(result.ok).toBe(false);
    expect(result.lines).toContain("fail suite missing from the report");
  });

  it("asks a narrowed run only for the suites it named", () => {
    const known = { ...listed(["sandbox"]), "b.real.test.ts": ["0123456789ab"] };
    const report = {
      testResults: [
        file([
          ["works", "passed"],
          ["sandbox", "skipped"],
        ]),
      ],
    };
    expect(proofSummary(report, listedFor([`packages/x/src/${SUITE}`], known)).ok).toBe(true);
    expect(proofSummary(report, listedFor([], known)).ok).toBe(false);
    expect(proofSummary(report, listedFor([SUITE, "b.real.test.ts"], known)).ok).toBe(false);
  });

  it("prints no name of a suite or a case", () => {
    const result = summary([
      ["secret words", "failed"],
      ["other words", "passed"],
    ]);
    expect(result.lines.join("\n")).not.toMatch(/secret|words|real\.test/u);
  });

  it("lists every case by number only", () => {
    for (const cases of Object.values(LISTED))
      for (const id of cases) expect(id).toMatch(/^[a-f0-9]{12}$/u);
  });
});
