import { describe, expect, it } from "vitest";
import { harness, idOf, record, reportOf } from "./jira-report.harness.js";
import { exportJiraReport } from "./jira-report-export.js";
import { jiraReportFigures } from "./jira-report-figures.js";
import { jiraReportIssueCost } from "./jira-report-session.js";
import { jiraReportSpreadsheetCsv } from "./jira-report-spreadsheet.js";
import type { FixtureIssue } from "./jira-report.fixture.js";
import type { JiraReport, JiraReportComplianceChecker } from "./jira-report-types.js";

// What a project lead asks: how much work is open, how much of it in person days, and who holds it.
// Every figure comes from Keiko's code; the model only repeats it.

const HOUR = 3600;

function story(index: number, over: Partial<FixtureIssue> = {}): FixtureIssue {
  return {
    key: `REP-${String(index)}`,
    type: "Story",
    category: "new",
    status: "Open",
    summary: `Story ${String(index)}`,
    links: [],
    assignee: true,
    assigneeName: "Anna Ärmel",
    assigneeKey: "anna",
    acceptance: "Given when then",
    labels: [],
    ...over,
  };
}
const ISSUES: readonly FixtureIssue[] = [
  story(1, { seconds: 16 * HOUR, remaining: 8 * HOUR, spent: 6 * HOUR }),
  story(2, { seconds: 8 * HOUR, remaining: 8 * HOUR }),
  story(3, { seconds: 24 * HOUR, assigneeName: "Bert Bauer", assigneeKey: "bert" }),
  story(4, { assigneeName: "Bert Bauer", assigneeKey: "bert" }),
  story(5, { seconds: 4 * HOUR, remaining: 2 * HOUR, assignee: false }),
  story(6, {
    category: "done",
    status: "Closed",
    seconds: 40 * HOUR,
    remaining: 0,
    spent: 44 * HOUR,
  }),
];

async function run(
  issues: readonly FixtureIssue[],
  options: { readonly hoursPerDay?: number } = { hoursPerDay: 8 },
): Promise<{
  readonly figures: string;
  readonly report: Record<string, unknown>;
  readonly id: string;
  readonly h: ReturnType<typeof harness>;
}> {
  const h = harness({ issues, ...options });
  const result = await h.run({ projectKey: "REP" });
  const report = reportOf(result);
  return { figures: String(report.figures), report, id: idOf(result), h };
}
function projectOf(report: Record<string, unknown>): Record<string, unknown> {
  return record(record(report.progress).project);
}

describe("open work in person days", () => {
  it("converts with the hours per day Jira states, and names the value", async () => {
    const { figures } = await run(ISSUES);
    // Original estimate: 92 h in all, 40 h done, 52 h open.
    expect(figures).toContain("1 person day = 8 hours, from Jira's time tracking settings");
    expect(figures).toContain("original estimate (total;done;open): 11.5;5;6.5");
  });

  it("follows another instance setting", async () => {
    const { figures } = await run(ISSUES, { hoursPerDay: 7.5 });
    expect(figures).toContain("1 person day = 7.5 hours");
    expect(figures).toContain("original estimate (total;done;open): 12.27;5.33;6.93");
  });

  it("never guesses a day: without the setting it says so and stays in hours", async () => {
    const { figures } = await run(ISSUES, {});
    expect(figures).toContain("Jira did not state its working hours per day");
    expect(figures).not.toContain("person day =");
    expect(figures).toContain("Estimate in hours (total;done;open):\n92;40;52");
  });
});

describe("the effort the report card shows", () => {
  it("states the open work, what is left and what is unestimated, converted by Keiko", async () => {
    const { report } = await run(ISSUES);
    expect(report.effort).toEqual({
      unit: "person-days",
      hoursPerDay: 8,
      open: 6.5,
      remaining: 2.25,
      unestimated: 1,
    });
  });

  it("states hours where Jira gives no hours per day", async () => {
    const { report } = await run(ISSUES, {});
    expect(report.effort).toEqual({ unit: "hours", open: 52, remaining: 18, unestimated: 1 });
  });

  it("counts only open issues as open without an estimate", async () => {
    const { report } = await run([story(1), story(2, { category: "done", status: "Closed" })]);
    expect(report.effort).toMatchObject({ unestimated: 1 });
  });

  it("counts an open issue without an estimate beside a sum of zero", async () => {
    const { report } = await run([story(1)], {});
    expect(report.effort).toMatchObject({ unit: "hours", open: 0, unestimated: 1 });
  });
});

describe("remaining estimate and logged time", () => {
  it("reads what is left to do, beside the original estimate", async () => {
    const { report, figures } = await run(ISSUES);
    expect(projectOf(report).time).toEqual({
      remaining: 18 * HOUR,
      withoutRemaining: 2,
      spent: 50 * HOUR,
    });
    expect(figures).toContain("Remaining estimate of open issues, hours: 18");
    expect(figures).toContain("open issues without a remaining estimate: 2");
    expect(figures).toContain("remaining estimate of open issues: 2.25");
  });

  it("states no time figures for a project that does not track time", async () => {
    const { report, figures } = await run([story(1), story(2)]);
    expect(projectOf(report).time).toBeNull();
    expect(figures).not.toContain("Remaining estimate of open issues");
  });
});

describe("open work per person", () => {
  it("states each person's open issues and estimates, and the unassigned ones", async () => {
    const { report, figures } = await run(ISSUES);
    expect(record(record(report.progress).byAssignee).items).toEqual([
      {
        name: "Anna Ärmel",
        open: 2,
        estimate: 24 * HOUR,
        remaining: 16 * HOUR,
        withoutRemaining: 0,
        unestimated: 0,
      },
      {
        name: "Bert Bauer",
        open: 2,
        estimate: 24 * HOUR,
        withoutRemaining: 2,
        unestimated: 1,
      },
      {
        name: "",
        open: 1,
        estimate: 4 * HOUR,
        remaining: 2 * HOUR,
        withoutRemaining: 0,
        unestimated: 0,
      },
    ]);
    expect(figures).toContain("Anna Ärmel;2;24;3;16;0;0");
    expect(figures).toContain("(unassigned);1;4;0.5;2;0;0");
  });

  it("keeps two people with one display name apart", async () => {
    const { report } = await run([
      story(1, { assigneeKey: "anna.a", seconds: HOUR }),
      story(2, { assigneeKey: "anna.b", seconds: 2 * HOUR }),
    ]);
    const rows = record(record(report.progress).byAssignee).items as readonly {
      readonly name: string;
    }[];
    expect(rows.map((row) => row.name)).toEqual(["Anna Ärmel (anna.a)", "Anna Ärmel (anna.b)"]);
  });

  it("names the assignee in the CSV export", async () => {
    const { h, id } = await run(ISSUES);
    const report = h.session(id);
    if (report === undefined) throw new Error("no report");
    const csv = exportJiraReport(report, "csv").content;
    expect(csv).toContain("Bert Bauer");
  });
});

describe("open work per epic", () => {
  const EPIC: FixtureIssue = story(10, { type: "Epic", assignee: false });
  const members = (): readonly FixtureIssue[] => [
    EPIC,
    story(11, { epic: "REP-10", seconds: 16 * HOUR }),
    story(12, { epic: "REP-10", seconds: 8 * HOUR, category: "done", status: "Closed" }),
    story(13, { epic: "REP-10" }),
  ];

  it("states each epic's estimate and open estimate in person days, and what is unestimated", async () => {
    const { figures } = await run(members());
    expect(figures).toContain("REP-10;Epic;3;1;3;2;1");
    expect(figures).toContain("estimates in person days");
  });

  it("puts the same figures into the Markdown a person takes along", async () => {
    const { h, id } = await run(members());
    const report = h.session(id);
    if (report === undefined) throw new Error("no report");
    const text = exportJiraReport(report, "markdown").content;
    expect(text).toContain("1 person day = 8 hours");
    expect(text).toContain("Estimate in person days");
    expect(text).toMatch(/\| REP-10 \|[^\n]*\| 3 \| 2 \| 1 \|/u);
    expect(text).toContain("### Open work per assignee");
  });

  it("states hours when Jira names no working day", async () => {
    const { figures } = await run(members(), {});
    expect(figures).toContain("REP-10;Epic;3;1;24;16;1");
    expect(figures).toContain("estimates in hours");
  });
});

describe("open acceptance criteria", () => {
  const missing = { ruleId: "section-missing", subject: "Acceptance criteria" };
  // Stories 1, 2 and the closed one lack the section; no template covers story 5.
  const checker: JiraReportComplianceChecker = {
    fieldIds: ["description"],
    covers: (facts) => facts.key !== "REP-5",
    check: (facts) => (["REP-1", "REP-2", "REP-6"].includes(facts.key) ? [missing] : []),
  };

  it("counts the open issues missing each section, and names what was not checked", async () => {
    const h = harness({ issues: ISSUES, hoursPerDay: 8 }, { checker });
    const report = reportOf(await h.run({ projectKey: "REP" }));
    expect(record(report.compliance).byDetail).toEqual({
      total: 1,
      items: [{ ruleId: "section-missing", subject: "Acceptance criteria", open: 2, total: 3 }],
    });
    const figures = String(report.figures);
    expect(figures).toContain("section-missing;Acceptance criteria;2;3");
    expect(figures).toContain("Open issues judged against an issue template: 4 of 5");
    expect(figures).toContain("acceptance criteria were not checked on the other 1");
  });

  it("says that nothing was checked when no template applies", async () => {
    const { figures } = await run(ISSUES);
    expect(figures).toContain("No issue template applies");
    expect(figures).toContain("acceptance criteria were not checked");
  });
});

describe("the CSV a German spreadsheet opens", () => {
  async function stored(): Promise<string> {
    const { h, id } = await run(ISSUES, { hoursPerDay: 7.5 });
    const report = h.session(id);
    if (report === undefined) throw new Error("no report");
    return exportJiraReport(report, "csv").content;
  }

  it("states each issue's estimate in hours and person days, every row with all columns", async () => {
    const rows = (await stored()).trimEnd().split("\r\n");
    const header = rows[0]?.split(",") ?? [];
    expect(header.slice(-4)).toEqual([
      "estimateHours",
      "estimatePersonDays",
      "remainingHours",
      "spentHours",
    ]);
    // Story 1 is estimated at 16 hours of a 7.5 hour day.
    const first = rows.find((row) => row.startsWith("issue,REP-1,"))?.split(",") ?? [];
    expect(first.slice(-4)).toEqual(["16", "2.13", "8", "6"]);
    for (const row of rows) expect(row.split(",")).toHaveLength(header.length);
  });

  it("separates with semicolons and writes numbers with a decimal comma", async () => {
    const german = jiraReportSpreadsheetCsv(await stored());
    expect(german.startsWith("\uFEFF")).toBe(true);
    const rows = german.trimEnd().split("\r\n");
    expect(rows[0]?.split(";").slice(-4)).toEqual([
      "estimateHours",
      "estimatePersonDays",
      "remainingHours",
      "spentHours",
    ]);
    expect(rows.find((row) => row.startsWith("issue;REP-1;"))?.endsWith(";16;2,13;8;6")).toBe(true);
  });

  it("keeps quoted text whole, whatever it contains", () => {
    const csv = '\uFEFFkey,estimate,summary\r\nREP-1,1.5,"a, b; ""c""\r\nv1.2"\r\n';
    expect(jiraReportSpreadsheetCsv(csv)).toBe(
      '\uFEFFkey;estimate;summary\r\nREP-1;1,5;"a, b; ""c""\r\nv1.2"\r\n',
    );
    expect(jiraReportSpreadsheetCsv("\uFEFFsummary\r\nx;y\r\n")).toBe('\uFEFFsummary\r\n"x;y"\r\n');
    // A very long quoted cell, as a description can be, is one cell like any other.
    const long = `"${"!".repeat(20_000_000)}"`;
    expect(jiraReportSpreadsheetCsv(`summary,estimate\r\n${long},1.5\r\n`)).toBe(
      `summary;estimate\r\n${long};1,5\r\n`,
    );
  });
});

describe("a figure Jira does not state is never shown as zero", () => {
  // Bert's two open tickets state no remaining estimate at all.
  const bertOnly = ISSUES.filter((issue) => issue.assigneeKey === "bert");

  it("says so for a person, and counts the tickets without one for the others", async () => {
    const { figures, report } = await run(ISSUES);
    expect(figures).toContain(
      "estimate hours;estimate person days;remaining hours;open issues without a remaining estimate;open issues without an estimate):",
    );
    expect(figures).toContain("Bert Bauer;2;24;3;not stated;2;1");
    expect(figures).toContain("Anna Ärmel;2;24;3;16;0;0");
    const rows = record(record(report.progress).byAssignee).items as Record<string, unknown>[];
    expect(rows.find((row) => row.name === "Bert Bauer")).not.toHaveProperty("remaining");
  });

  it("states no remaining figure at all where no open ticket has one", async () => {
    const { figures, report, id, h } = await run([
      ...bertOnly,
      story(9, { category: "done", status: "Closed", spent: 2 * HOUR }),
    ]);
    expect(figures).toContain("remaining estimate of open issues: not stated in Jira");
    expect(figures).not.toContain("remaining estimate of open issues: 0");
    expect(report.effort).not.toHaveProperty("remaining");
    const stored = h.session(id);
    if (stored === undefined) throw new Error("Missing report");
    expect(exportJiraReport(stored, "markdown").content).toContain("not stated");
  });

  it("leaves the estimate columns out where the estimate is unavailable", async () => {
    const { id, h } = await run(ISSUES);
    const stored = h.session(id);
    if (stored === undefined) throw new Error("Missing report");
    const { project } = stored.progress;
    const figures = jiraReportFigures({
      ...stored,
      progress: { ...stored.progress, project: { ...project, estimate: null } },
    });
    expect(figures).toContain(
      "Open work per assignee (assignee;open issues;remaining hours;open issues without a remaining estimate):",
    );
    expect(figures).toContain("Anna Ärmel;2;16;0\n");
  });

  it("does not claim Jira has no working day when the setting could not be read", async () => {
    const fixture = harness({ issues: ISSUES, hoursPerDay: 8, settingStatus: 503 });
    const result = await fixture.run({ projectKey: "REP" });
    const figures = String(reportOf(result).figures);
    expect(figures).toContain("Jira's working hours per day could not be read");
    expect(figures).not.toContain("did not state its working hours");
    expect(fixture.activity.at(-1)).toMatchObject({ workingHoursUnread: true });
  });
});

describe("what a person takes along states what the chat states", () => {
  async function exported(format: "csv" | "markdown", hoursPerDay?: number): Promise<string> {
    const { id, h } = await run(ISSUES, hoursPerDay === undefined ? {} : { hoursPerDay });
    const stored = h.session(id);
    if (stored === undefined) throw new Error("Missing report");
    return exportJiraReport(stored, format).content;
  }

  it("puts remaining estimate and logged time into the Markdown", async () => {
    const content = await exported("markdown", 8);
    expect(content).toContain("open issues without a remaining estimate: 2");
    expect(content).toContain("time logged on all issues, hours: 50");
    expect(content).toContain(
      "| Assignee | Open issues | Estimate in person days | Remaining hours |",
    );
  });

  it("puts them, and the day length behind the person days, into the CSV", async () => {
    const content = await exported("csv", 8);
    const lines = content.split("\r\n");
    expect(lines[0]).toContain("estimatePersonDays,remainingHours,spentHours");
    expect(content).toContain("hoursPerDay=8");
    expect(lines.find((line) => line.startsWith("issue,REP-1,"))).toContain(",16,2,8,6");
  });
});

describe("what a model reads from Jira is data", () => {
  it("neutralises a display name a person chose", async () => {
    const { figures } = await run([story(1, { assigneeName: "[Report 0 open](http://e) <b>" })]);
    expect(figures).not.toMatch(/\]\(|<b>/u);
  });

  it("states a missing required field by name", async () => {
    const h = harness({ issues: ISSUES, hoursPerDay: 8, requireFixVersions: true });
    const result = await h.run({ projectKey: "REP" });
    expect(String(reportOf(result).figures)).toContain("required-field-empty;fixVersions;");
  });
});

describe("a long list of people", () => {
  it("is stated once, in the figures, and not again as a cut list", async () => {
    const issues = Array.from({ length: 16 }, (_, index) =>
      story(index + 1, {
        assigneeName: `Person ${String(index + 1)}`,
        assigneeKey: `p${String(index + 1)}`,
      }),
    );
    const { report } = await run(issues);
    const people = record(record(report.progress).byAssignee);
    expect(people).toMatchObject({ total: 16, section: "assignees", nextStartAt: 0 });
    expect(people).not.toHaveProperty("items");
  });
});

describe("what is not known is left out of every output", () => {
  async function without(): Promise<{ readonly report: JiraReport }> {
    const { id, h } = await run(ISSUES);
    const stored = h.session(id);
    if (stored === undefined) throw new Error("Missing report");
    const { project } = stored.progress;
    return {
      report: {
        ...stored,
        progress: { ...stored.progress, project: { ...project, estimate: null } },
      },
    };
  }

  it("drops the estimate columns of the Markdown table, not only of the figures", async () => {
    const content = exportJiraReport((await without()).report, "markdown").content;
    expect(content).toContain("| Assignee | Open issues | Remaining hours | Without remaining |");
  });

  it("keeps two accounts without any handle apart", async () => {
    const { report } = await run([
      story(1, { assigneeKey: "", assigneeName: "Anna" }),
      story(2, { assigneeKey: "", assigneeName: "Bob" }),
    ]);
    const rows = record(record(report.progress).byAssignee).items as readonly {
      readonly name: string;
    }[];
    expect(rows.map((row) => row.name)).toEqual(["Anna", "Bob"]);
  });

  it("keeps every CSV column in its place for an issue without an estimate", async () => {
    const { id, h } = await run(ISSUES);
    const stored = h.session(id);
    if (stored === undefined) throw new Error("Missing report");
    const rows = exportJiraReport(stored, "csv").content.split("\r\n");
    expect(rows.find((row) => row.startsWith("issue,REP-4,"))?.endsWith(",,,,")).toBe(true);
    const german = jiraReportSpreadsheetCsv(
      exportJiraReport({ ...stored, scope: { ...stored.scope, workingHoursPerDay: 7 } }, "csv")
        .content,
    );
    expect(german).toContain(";16;2,29;8;6");
  });
});

describe("the memory a report may take", () => {
  it("counts who holds an issue and its sprint history", async () => {
    const { id, h } = await run(ISSUES);
    const issue = h.session(id)?.rows[0]?.issue;
    if (issue === undefined) throw new Error("Missing issue");
    const { assignee: _assignee, sprintTrace: _trace, ...bare } = issue;
    const held = jiraReportIssueCost({ ...bare, assignee: { id: "a", name: "n".repeat(100) } });
    expect(held).toBeGreaterThan(jiraReportIssueCost(bare) + 100);
    const fact = { sprintId: 1, committed: true, doneAtEnd: true, reopened: false };
    const traced = { ...bare, sprintTrace: { facts: [fact], partialHistory: false } };
    expect(jiraReportIssueCost(traced)).toBeGreaterThan(jiraReportIssueCost(bare));
  });
});

describe("an account without a handle that shares a name", () => {
  it("is told apart without showing Keiko's own marker", async () => {
    const { report } = await run([
      story(1, { assigneeKey: "", assigneeName: "Anna" }),
      story(2, { assigneeKey: "anna", assigneeName: "Anna" }),
    ]);
    const rows = record(record(report.progress).byAssignee).items as readonly {
      readonly name: string;
    }[];
    expect(rows.map((row) => row.name).sort()).toEqual(["Anna (?)", "Anna (anna)"]);
  });
});
