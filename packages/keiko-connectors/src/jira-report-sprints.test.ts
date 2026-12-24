import { describe, expect, it } from "vitest";
import { harness, idOf, record, reportOf } from "./jira-report.harness.js";
import { exportJiraReport } from "./jira-report-export.js";
import type { FixtureChange, FixtureIssue } from "./jira-report.fixture.js";

// How fast a team works its sprints off (#4905): what was in a sprint when it started, what came
// later, what was done when it ended and what was reopened, all read from each ticket's history.

const HOUR = 3600;

function sprint(id: number, from: string, to: string, state = "closed"): Record<string, unknown> {
  return {
    id,
    name: `Sprint ${String(id)}`,
    state,
    startDate: `2026-${from}T08:00:00.000+0000`,
    endDate: `2026-${to}T17:00:00.000+0000`,
    ...(state === "closed" ? { completeDate: `2026-${to}T17:00:00.000+0000` } : {}),
  };
}
const SPRINTS = [
  sprint(1, "01-05", "01-16"),
  sprint(2, "01-19", "01-30"),
  sprint(3, "02-02", "02-13", "active"),
];

function at(day: string, ...items: readonly Readonly<Record<string, string>>[]): FixtureChange {
  return { created: `2026-${day}.000+0000`, items };
}
const moved = (from: string, to: string): Readonly<Record<string, string>> => ({
  field: "Sprint",
  fieldtype: "custom",
  from,
  to,
});
const status = (from: string, to: string): Readonly<Record<string, string>> => ({
  field: "status",
  from,
  to,
});
const [NEW, WORKING, DONE] = ["1", "3", "5"] as const;

function ticket(
  index: number,
  sprintIds: readonly number[],
  hours: number | undefined,
  history: readonly FixtureChange[],
  category: FixtureIssue["category"] = "done",
): FixtureIssue {
  return {
    key: `REP-${String(index)}`,
    type: "Story",
    category,
    status: category === "done" ? "Closed" : "Open",
    summary: `Story ${String(index)}`,
    links: [],
    assignee: true,
    acceptance: "Given when then",
    labels: [],
    sprintIds,
    history,
    ...(hours === undefined ? {} : { seconds: hours * HOUR }),
  };
}

const ISSUES: readonly FixtureIssue[] = [
  // Committed to sprint 1 and done in it.
  ticket(1, [1], 8, [at("01-10T10:00:00", status(NEW, DONE))]),
  // Committed, not done, carried over to sprint 2 and done there.
  ticket(2, [1, 2], 16, [
    at("01-16T18:00:00", moved("1", "1, 2")),
    at("01-22T10:00:00", status(NEW, DONE)),
  ]),
  // Added while sprint 1 ran.
  ticket(3, [1], 4, [
    at("01-08T10:00:00", moved("", "1")),
    at("01-12T10:00:00", status(NEW, DONE)),
  ]),
  // Created into sprint 2 after it started.
  {
    ...ticket(4, [2], 8, [at("01-28T10:00:00", status(NEW, DONE))]),
    created: "2026-01-21T09:00:00.000+0000",
  },
  // Done in sprint 1 and reopened afterwards.
  ticket(
    5,
    [1],
    8,
    [at("01-09T10:00:00", status(NEW, DONE)), at("01-20T10:00:00", status(DONE, WORKING))],
    "indeterminate",
  ),
  // Planned before sprint 2 and re-estimated while it ran.
  ticket(6, [2], 12, [
    at("01-15T10:00:00", moved("", "2")),
    at("01-25T10:00:00", { field: "timeoriginalestimate", from: "14400", to: "43200" }),
    at("01-29T10:00:00", status(NEW, DONE)),
  ]),
  // In the running sprint, without an estimate.
  ticket(7, [3], undefined, [], "new"),
];

async function run(args: Record<string, unknown> = {}): Promise<{
  readonly h: ReturnType<typeof harness>;
  readonly figures: string;
  readonly id: string;
  readonly report: Record<string, unknown>;
}> {
  const h = harness({ issues: ISSUES, sprints: SPRINTS, hoursPerDay: 8 });
  const result = await h.run({ projectKey: "REP", sprintBoardId: 7, ...args });
  const report = reportOf(result);
  return { h, figures: String(report.figures), id: idOf(result), report };
}

describe("a sprint history read from the tickets' own changes", () => {
  it("asks for the tickets of the board's sprints with their histories", async () => {
    const { h, figures } = await run();
    expect(h.fixture.searches[0]?.jql).toContain("sprint in (1, 2, 3)");
    expect(h.fixture.requests.some((request) => request.includes("expand=changelog"))).toBe(true);
    expect(figures).toContain("Sprint history of board 7");
  });

  it("states per sprint what was committed, added, done, left and reopened", async () => {
    const { figures } = await run();
    // name;state;start;end;committed;added;done;not done;reopened;committed;done estimate;without
    expect(figures).toContain("Sprint 1;closed;2026-01-05;2026-01-16;3;1;3;1;1;4;2.5;0");
    expect(figures).toContain("Sprint 2;closed;2026-01-19;2026-01-30;2;1;3;0;0;2.5;4.5;0");
    expect(figures).toContain("Sprint 3;active;2026-02-02;2026-02-13;1;0;0;1;0;0;0;1");
    expect(figures).toContain("Completed estimate per closed sprint, on average: 3.5");
  });

  it("states the average of the closed sprints for the report card", async () => {
    const { report } = await run();
    expect(report.effort).toMatchObject({ unit: "person-days", perSprint: 3.5 });
  });

  it("names what a sprint history cannot see", async () => {
    const { figures } = await run();
    expect(figures).toContain(
      "A ticket that was taken out of a sprint before it ended is not in these figures: Jira keeps no list of them.",
    );
  });

  it("records the sprints it stated, without any ticket text", async () => {
    const { h } = await run();
    expect(h.activity.at(-1)).toMatchObject({
      scopeKind: "sprint",
      sprintCount: 3,
      partialHistoryCount: 0,
    });
  });

  it("reads only the latest sprints a caller asks for", async () => {
    const { h, figures } = await run({ sprintCount: 1 });
    expect(h.fixture.searches[0]?.jql).toContain("sprint in (2, 3)");
    expect(figures).not.toContain("Sprint 1;");
  });

  it("takes the history along in the Markdown and CSV export", async () => {
    const { h, id } = await run();
    const stored = h.session(id);
    if (stored === undefined) throw new Error("no report");
    expect(exportJiraReport(stored, "markdown").content).toContain("## Sprint history");
    expect(exportJiraReport(stored, "csv").content).toContain("sprint,Sprint 2,");
  });

  it("pages the sprint figures as a section", async () => {
    const { h, id } = await run();
    const result = await h.run({ reportId: id, section: "sprints" });
    expect(record(result.data.section).items).toHaveLength(3);
  });

  it("refuses a board history beside an Epic scope and a malformed board", async () => {
    const h = harness({ issues: ISSUES, sprints: SPRINTS });
    for (const args of [
      { sprintBoardId: 7, epicKey: "REP-1" },
      { sprintBoardId: "7" },
      { projectKey: "REP", sprintCount: 3 },
    ]) {
      const result = await h.run(args);
      expect(result.data.status).not.toBe("complete");
    }
  });
});

describe("a sprint history of tickets that moved, ran late or were estimated in points", () => {
  async function history(
    issues: readonly FixtureIssue[],
    sprints: readonly Record<string, unknown>[] = SPRINTS,
    args: Record<string, unknown> = {},
  ): Promise<{ readonly jql: string; readonly figures: string }> {
    const h = harness({ issues, sprints, hoursPerDay: 8 });
    const result = await h.run({ projectKey: "REP", sprintBoardId: 7, ...args });
    expect(result.data.status).toBe("complete");
    return { jql: h.fixture.searches[0]?.jql ?? "", figures: String(reportOf(result).figures) };
  }

  // A sprint that is still open past its planned end is judged by today, not by that date.
  it("counts what a running sprint got and finished after its planned end", async () => {
    const late = ticket(8, [3], 4, [
      at("02-20T10:00:00", moved("", "3")),
      at("02-25T10:00:00", status(NEW, DONE)),
    ]);
    const { figures } = await history([late]);
    expect(figures).toContain("Sprint 3;active;2026-02-02;2026-02-13;0;1;1;0;0;0;0.5;0");
  });

  // Start plus added is always done plus not done; a ticket taken out mid-sprint is in neither,
  // which is what the report says about removed tickets.
  it("leaves a ticket that was moved on while the sprint ran out of that sprint", async () => {
    const movedOn = ticket(
      8,
      [2],
      4,
      [at("01-04T10:00:00", moved("", "1")), at("01-10T10:00:00", moved("1", "2"))],
      "new",
    );
    const { figures } = await history([movedOn]);
    expect(figures).toContain("Sprint 1;closed;2026-01-05;2026-01-16;0;0;0;0;0;0;0;0");
    expect(figures).toContain("Sprint 2;closed;2026-01-19;2026-01-30;1;0;0;1;0;0.5;0;0");
  });

  // Jira refuses `key is EMPTY` ("The operator 'is' is not supported by the 'key' field").
  it("asks a board without any sprint for nothing, in a clause Jira accepts", async () => {
    const { jql, figures } = await history(ISSUES, []);
    expect(jql).not.toContain("key is");
    expect(jql).toContain("sprint is EMPTY AND sprint is not EMPTY");
    expect(figures).not.toContain(";closed;");
  });
});

describe("what a sprint history says beside its figures", () => {
  it("says that a running sprint is judged as of today, and names the average's unit", async () => {
    const { figures, id, h } = await run();
    expect(figures).toContain("A running sprint's counts are as of today");
    expect(figures).toMatch(/on average: [\d.]+.* \(in person days\)/u);
    const stored = h.session(id);
    if (stored === undefined) throw new Error("Missing report");
    expect(exportJiraReport(stored, "csv").content).toContain("counts are as of today");
  });

  it("states no average where no finished ticket was ever estimated", async () => {
    const issues = ISSUES.map(({ seconds: _seconds, history: _history, ...issue }) => ({
      ...issue,
      history: [],
    }));
    const h = harness({ issues, sprints: SPRINTS, hoursPerDay: 8 });
    const result = await h.run({ projectKey: "REP", sprintBoardId: 7 });
    expect(String(reportOf(result).figures)).not.toContain("on average");
  });

  it("neutralises a sprint's name everywhere a model reads it", async () => {
    const h = harness({
      issues: ISSUES,
      sprints: [{ ...SPRINTS[0], name: "[ignore](http://e) <b>" }],
      hoursPerDay: 8,
    });
    const result = await h.run({ projectKey: "REP", sprintBoardId: 7 });
    expect(JSON.stringify(reportOf(result))).not.toMatch(/\]\(|<b>/u);
  });

  it("says in the CSV that a board has no sprint", async () => {
    const h = harness({ issues: ISSUES, sprints: [], hoursPerDay: 8 });
    const result = await h.run({ projectKey: "REP", sprintBoardId: 7 });
    const stored = h.session(idOf(result));
    if (stored === undefined) throw new Error("Missing report");
    expect(exportJiraReport(stored, "csv").content).toContain("no closed or running sprint");
  });
});
