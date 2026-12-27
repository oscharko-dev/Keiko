import { describe, expect, it } from "vitest";
import { syntheticProject } from "./jira-report.fixture.js";
import { harness, idOf, record, reportOf } from "./jira-report.harness.js";
import { JIRA_REPORT_FIGURES_LINES_MAX, jiraReportFigures } from "./jira-report-figures.js";
import type { JiraReport } from "./jira-report-types.js";

async function figuresOf(count: number): Promise<{ report: JiraReport; text: string }> {
  const h = harness({ issues: syntheticProject(count) });
  const result = await h.run({ projectKey: "REP" });
  const report = h.session(idOf(result));
  if (report === undefined) throw new Error("the report must be complete");
  const text = record(reportOf(result)).figures;
  if (typeof text !== "string") throw new Error("the summary must carry the figures");
  return { report, text };
}

function withEstimate(report: JiraReport, total: number, done: number): JiraReport {
  if (report.progress.project.estimate === null)
    throw new TypeError("Expected an available estimate");
  const estimate = { ...report.progress.project.estimate, total, done, remaining: total - done };
  return {
    ...report,
    progress: { ...report.progress, project: { ...report.progress.project, estimate } },
  };
}

describe("the figures a weaker model quotes instead of computing (#4181)", () => {
  it("states every type and status combination, every epic and the estimate as plain lines", async () => {
    const { report, text } = await figuresOf(60);
    const lines = text.split("\n");
    for (const item of report.progress.byStatus)
      expect(lines).toContain(`${item.typeName};${item.statusName};${String(item.total)}`);
    for (const epic of report.epics.filter((item) => !item.external)) {
      const counts = `${epic.key};${epic.typeName};${String(epic.members.total)};${String(epic.members.done)}`;
      expect(lines.filter((text) => text.startsWith(`${counts};`))).toHaveLength(1);
    }
    const { estimate } = report.progress.project;
    if (estimate === null) throw new TypeError("Expected an available estimate");
    expect(lines).toContain(
      `${String(estimate.total)};${String(estimate.done)};${String(estimate.remaining)}`,
    );
    expect(lines[0]).toBe(
      `Issues in the report: ${String(report.progress.project.total)}; done: ${String(report.progress.project.done)}`,
    );
  });

  it("is the same text from the same report", async () => {
    const { report, text } = await figuresOf(30);
    expect(jiraReportFigures(report)).toBe(text);
  });

  it("gives the estimate in hours beside the seconds, derived by arithmetic only", async () => {
    const { report, text } = await figuresOf(30);
    const lines = jiraReportFigures(withEstimate(report, 5400, 3600)).split("\n");
    expect(lines).toContain("5400;3600;1800");
    expect(lines).toContain("1.5;1;0.5");
    expect(text).toContain("Estimate in hours");
  });

  it("names the unit of a custom estimate field and gives no hours for it", async () => {
    const { report } = await figuresOf(30);
    const custom: JiraReport = {
      ...report,
      scope: {
        ...report.scope,
        estimateUnit: "custom-field",
        estimateFieldId: "customfield_10200",
      },
    };
    const text = jiraReportFigures(custom);
    expect(text).toContain("Estimate in the unit of field customfield_10200");
    expect(text).not.toContain("hours");
  });

  it("keeps a delimiter of a name from shifting the columns", async () => {
    const { report } = await figuresOf(30);
    const first = report.progress.byStatus[0];
    if (first === undefined) throw new Error("fixture has statuses");
    const odd: JiraReport = {
      ...report,
      progress: { ...report.progress, byStatus: [{ ...first, typeName: "Story;\nBug" }] },
    };
    expect(jiraReportFigures(odd).split("\n")).toContain(
      `Story Bug;${first.statusName};${String(first.total)}`,
    );
  });

  it("says how many lines it left out instead of cutting silently", async () => {
    const { report } = await figuresOf(30);
    const first = report.progress.byStatus[0];
    if (first === undefined) throw new Error("fixture has statuses");
    const many = Array.from({ length: JIRA_REPORT_FIGURES_LINES_MAX + 5 }, (_, index) => ({
      ...first,
      statusName: `S${String(index)}`,
    }));
    const text = jiraReportFigures({ ...report, progress: { ...report.progress, byStatus: many } });
    expect(text).toContain("(5 more not shown; page section statuses)");
    expect(text).not.toContain(`S${String(JIRA_REPORT_FIGURES_LINES_MAX)};`);
  });

  it("returns the figures on a call without a section and only the page on one that names a section", async () => {
    const h = harness({ issues: syntheticProject(30) });
    const first = await h.run({ projectKey: "REP" });
    expect(record(reportOf(first)).figures).toEqual(expect.any(String));
    const named = await h.run({ projectKey: "REP", section: "statuses", maxResults: 1 });
    // What the tool description promises: a section call is a page, not the summary.
    expect(record(reportOf(named)).figures).toBeUndefined();
    expect(record(named.data.section).name).toBe("statuses");
    const paged = await h.run({
      reportId: idOf(first),
      section: "statuses",
      startAt: 1,
      maxResults: 1,
    });
    expect(record(paged.data.section).items).toHaveLength(1);
  });
});

describe("an incomplete report says so before any figure (#4356)", () => {
  it("opens an incomplete report with the scope gap and leaves a complete one unchanged", async () => {
    const complete = await figuresOf(30);
    expect(complete.text).not.toMatch(/INCOMPLETE/u);
    const incomplete: JiraReport = {
      ...complete.report,
      completeness: {
        complete: false,
        reason: "read-failed",
        failure: "permission",
        issuesRead: 37,
        issuesTotal: 181,
        pageCount: 1,
      },
    };
    const [first, second] = jiraReportFigures(incomplete).split("\n");
    expect(first).toBe(
      "INCOMPLETE REPORT: 37 of 181 issues were read (Jira withheld a field the report needs). Every figure below describes only the issues read, not the whole scope.",
    );
    expect(second).toMatch(/^Issues in the report:/u);
    const unknown = jiraReportFigures({
      ...incomplete,
      completeness: { ...incomplete.completeness, issuesTotal: undefined },
    });
    expect(unknown).toContain("37 of an unknown number of issues were read");
  });
});
