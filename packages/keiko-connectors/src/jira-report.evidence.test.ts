import { describe, expect, it } from "vitest";
import {
  JIRA_REPORT_RESULT_BYTES_MAX,
  parseJiraIssueTemplate,
  type JiraIssueTemplate,
} from "@oscharko-dev/keiko-contracts/runtime/atlassian-connectors";
import {
  TOOL_CATALOG_LIMITS,
  type CatalogJsonObject,
} from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import type { ManagedMcpToolResult } from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import type { AtlassianHttpBodyPort } from "./atlassian-http-port.js";
import { CONTEXT, NOW, idOf, record, reportOf } from "./jira-report.harness.js";
import {
  ACCEPTANCE,
  DECOY_BLOB,
  EPIC_LINK,
  POINTS,
  fixtureJira,
  response,
  syntheticProject,
  type FixtureIssue,
  type FixtureOptions,
} from "./jira-report.fixture.js";
import { exportJiraReport, jiraReportCommentText } from "./jira-report-export.js";
import type { JiraReportHttp } from "./jira-report-http.js";
import { loadRequiredFields } from "./jira-report-metadata.js";
import { JIRA_REPORT_SESSION_MAX_BYTES } from "./jira-report-session.js";
import { createJiraReportStore } from "./jira-report-store.js";
import {
  executeJiraReportTool,
  type JiraReportActivity,
  type JiraReportToolDeps,
} from "./jira-report-tool.js";
import type { JiraIssueTemplateSet } from "./jira-managed-template-gate.js";
import type { JiraReport } from "./jira-report-types.js";
import type { ManagedMcpInvocationContext } from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";

type Body = Record<string, unknown>;
/** Rewrites a Jira answer in flight: the path it answers and its parsed body. */
type Rewrite = (path: string, body: Body) => Body;

function through(http: AtlassianHttpBodyPort, rewrite: Rewrite | undefined): AtlassianHttpBodyPort {
  if (rewrite === undefined) return http;
  return async (request) => {
    const answer = await http(request);
    if (answer.kind !== "response" || answer.status !== 200) return answer;
    const path = new URL(request.url).pathname.replace(/^.*\/rest\/api\/2\//u, "");
    return response(rewrite(path, JSON.parse(answer.bodyText) as Body));
  };
}
function issuesOf(body: Body): Body[] {
  return Array.isArray(body.issues) ? (body.issues as Body[]) : [];
}
function fieldsOf(issue: Body): Body {
  return issue.fields as Body;
}

interface Run {
  readonly result: ManagedMcpToolResult;
  readonly report: JiraReport | undefined;
  readonly again: () => Promise<ManagedMcpToolResult>;
  readonly call: (args: CatalogJsonObject) => Promise<ManagedMcpToolResult>;
}
async function run(
  options: FixtureOptions,
  extra: {
    readonly rewrite?: Rewrite;
    readonly args?: CatalogJsonObject;
    readonly deps?: Partial<JiraReportToolDeps<ManagedMcpInvocationContext>>;
    readonly templates?: JiraIssueTemplateSet;
  } = {},
): Promise<Run> {
  const fixture = fixtureJira(options);
  const store = createJiraReportStore({ now: () => NOW });
  const { templates } = extra;
  const connection = {
    deployment: "data-center" as const,
    baseUrl: "https://jira.example.invalid/context",
    identity: "credential-1",
    http: through(fixture.http, extra.rewrite),
    ...(templates === undefined ? {} : { issueTemplates: (): JiraIssueTemplateSet => templates }),
  };
  const deps: JiraReportToolDeps<ManagedMcpInvocationContext> = {
    store,
    owner: () => "chat-1",
    now: () => NOW,
    sleep: () => Promise.resolve(),
    ...extra.deps,
  };
  const call = (args: CatalogJsonObject): Promise<ManagedMcpToolResult> =>
    executeJiraReportTool(args, CONTEXT, connection, deps);
  const result = await call({ projectKey: "REP", ...extra.args });
  const id = idOf(result);
  const again = (): Promise<ManagedMcpToolResult> => call({ reportId: id });
  return { result, report: store.peek(id, "chat-1")?.report, again, call };
}
async function finished(started: Run): Promise<Run> {
  if (started.result.data.status !== "reading") return started;
  const result = await started.again();
  return { ...started, result, report: undefined };
}
function completenessOf(result: ManagedMcpToolResult): Record<string, unknown> {
  return record(reportOf(result).completeness);
}

describe("an omitted requested field is unreadable evidence, never an empty value (D1)", () => {
  const issues = syntheticProject(40);
  const options: FixtureOptions = { issues, requireFixVersions: true };

  it("control: an explicit null counts as unassigned and an empty required field deviates", async () => {
    const { result } = await run(options);
    expect(result.data.status).toBe("complete");
    const report = reportOf(result);
    expect(record(report.progress).unassigned).toBeGreaterThan(0);
    expect(record(report.compliance).deviationCount).toBeGreaterThan(0);
  });

  it("ends incomplete when the hits leave out the assignee and the required fields", async () => {
    const strip: Rewrite = (path, body) => {
      if (path !== "search") return body;
      for (const issue of issuesOf(body)) {
        const fields = fieldsOf(issue);
        Reflect.deleteProperty(fields, "assignee");
        Reflect.deleteProperty(fields, ACCEPTANCE);
      }
      return body;
    };
    const { result } = await run(options, { rewrite: strip });
    expect(result.data.status).toBe("incomplete");
    expect(completenessOf(result)).toMatchObject({
      complete: false,
      reason: "read-failed",
      failure: "permission",
    });
  });

  it("ends incomplete when only the assignee is left out", async () => {
    const strip: Rewrite = (path, body) => {
      if (path === "search")
        for (const issue of issuesOf(body)) Reflect.deleteProperty(fieldsOf(issue), "assignee");
      return body;
    };
    const { result } = await run(options, { rewrite: strip });
    expect(completenessOf(result)).toMatchObject({ complete: false, failure: "permission" });
  });

  it.each(["timeoriginalestimate", POINTS])(
    "refuses to report a complete zero estimate when requested field %s is absent",
    async (estimateFieldId) => {
      const { result } = await run(options, {
        args: { estimateFieldId },
        rewrite: (path, body) => {
          if (path === "search")
            for (const issue of issuesOf(body))
              Reflect.deleteProperty(fieldsOf(issue), estimateFieldId);
          return body;
        },
      });
      expect(result.data.status).toBe("incomplete");
      expect(completenessOf(result)).toMatchObject({
        complete: false,
        reason: "read-failed",
        failure: "permission",
        issuesRead: 0,
      });
    },
  );

  it("retains only the measured prefix when a later page omits an estimate, with body-free failure facts", async () => {
    const activity: JiraReportActivity[] = [];
    const { result } = await run(
      { ...options, pageClamp: 7 },
      {
        deps: { activity: (item) => activity.push(item) },
        rewrite: (path, body) => {
          if (path === "search")
            for (const issue of issuesOf(body))
              if (issue.key === "REP-15")
                Reflect.deleteProperty(fieldsOf(issue), "timeoriginalestimate");
          return body;
        },
      },
    );
    expect(result.data.status).toBe("incomplete");
    expect(completenessOf(result)).toMatchObject({
      complete: false,
      failure: "permission",
      issuesRead: 14,
      issuesTotal: 40,
    });
    const expected = issues.slice(0, 14).reduce((sum, issue) => sum + (issue.seconds ?? 0), 0);
    expect(record(record(record(reportOf(result).progress).project).estimate).total).toBe(expected);
    expect(activity).toHaveLength(1);
    expect(activity[0]).toMatchObject({
      phase: "read",
      status: "incomplete",
      reason: "read-failed",
      failure: "permission",
      issuesRead: 14,
      issuesTotal: 40,
    });
    expect(activity[0]?.pageCount).toBeGreaterThan(2);
    expect(JSON.stringify(activity)).not.toMatch(/REP-|timeoriginalestimate|jira\.example/u);
  });

  it.each([
    ["timeoriginalestimate", "private-estimate"],
    ["timeoriginalestimate", { value: 3600 }],
    ["timeoriginalestimate", -1],
    [POINTS, "private-estimate"],
    [POINTS, { value: 3 }],
    [POINTS, -1],
  ] as const)("refuses a non-null unusable estimate in %s: %j", async (estimateFieldId, value) => {
    const activity: JiraReportActivity[] = [];
    const { result } = await run(
      { ...options, pageClamp: 7 },
      {
        args: { estimateFieldId },
        deps: { activity: (item) => activity.push(item) },
        rewrite: (path, body) => {
          if (path === "search")
            for (const issue of issuesOf(body))
              if (issue.key === "REP-15") fieldsOf(issue)[estimateFieldId] = value;
          return body;
        },
      },
    );
    expect(result.data.status).toBe("incomplete");
    expect(completenessOf(result)).toMatchObject({
      complete: false,
      reason: "read-failed",
      failure: "malformed-payload",
      issuesRead: 14,
      issuesTotal: 40,
    });
    expect(activity).toHaveLength(1);
    expect(activity[0]).toMatchObject({
      status: "incomplete",
      reason: "read-failed",
      failure: "malformed-payload",
      issuesRead: 14,
    });
    expect(JSON.stringify(activity)).not.toMatch(
      /private-estimate|REP-|customfield_|timeoriginalestimate/u,
    );
  });

  it.each([null, 0])(
    "keeps an explicit %s estimate distinct from an unreadable field",
    async (estimate) => {
      const { result } = await run(options, {
        rewrite: (path, body) => {
          if (path === "search")
            for (const issue of issuesOf(body)) fieldsOf(issue).timeoriginalestimate = estimate;
          return body;
        },
      });
      expect(result.data.status).toBe("complete");
      expect(record(record(record(reportOf(result).progress).project).estimate)).toEqual({
        total: 0,
        done: 0,
        remaining: 0,
        unestimated: estimate === null ? 40 : 0,
      });
    },
  );
});

describe("requirement coverage needs every requested trace source", () => {
  it.each([
    ["labels", undefined],
    ["description", undefined],
    ["summary", undefined],
    ["labels", null],
    ["labels", "REQ-999"],
    ["labels", ["REQ-999", 42]],
    ["labels", [null]],
    ["description", 17],
    ["summary", null],
  ] as const)(
    "keeps the measured prefix incomplete with unreadable %s evidence (%j) on a later page",
    async (fieldId, value) => {
      const activity: JiraReportActivity[] = [];
      const { result } = await run(
        { issues: syntheticProject(40), pageClamp: 7 },
        {
          args: { requirementIds: ["REQ-999"] },
          deps: { activity: (item) => activity.push(item) },
          rewrite: (path, body) => {
            if (path === "search")
              for (const issue of issuesOf(body)) {
                if (issue.key !== "REP-15") continue;
                if (value === undefined) Reflect.deleteProperty(fieldsOf(issue), fieldId);
                else fieldsOf(issue)[fieldId] = value;
              }
            return body;
          },
        },
      );
      expect(result.data.status).toBe("incomplete");
      expect(completenessOf(result)).toMatchObject({
        complete: false,
        reason: "read-failed",
        failure: "permission",
        issuesRead: 14,
        issuesTotal: 40,
      });
      expect(activity.at(-1)).toMatchObject({
        phase: "read",
        status: "incomplete",
        failure: "permission",
        issuesRead: 14,
      });
      expect(activity.at(-1)?.pageCount).toBeGreaterThan(2);
      expect(JSON.stringify(activity)).not.toMatch(/REP-|REQ-|description|labels|summary/u);
    },
  );

  it.each([
    [[], null],
    [[""], null],
    [[], ""],
    [[""], ""],
  ] as const)(
    "keeps observed labels %j and description %j readable across native pages",
    async (labels, description) => {
      const { result } = await run(
        { issues: syntheticProject(23), pageClamp: 5 },
        {
          args: { requirementIds: ["REQ-999"] },
          rewrite: (path, body) => {
            if (path === "search")
              for (const issue of issuesOf(body)) {
                fieldsOf(issue).labels = labels;
                fieldsOf(issue).description = description;
              }
            return body;
          },
        },
      );
      expect(result.data.status).toBe("complete");
      expect(completenessOf(result)).toMatchObject({
        complete: true,
        issuesRead: 23,
        issuesTotal: 23,
      });
      expect(completenessOf(result).pageCount).toBeGreaterThan(2);
      expect(record(reportOf(result).coverage).requirements).toMatchObject({
        declared: 1,
        covered: 0,
        uncovered: { total: 1, items: ["REQ-999"] },
      });
    },
  );
});

describe("create metadata is trusted only with Jira's completion evidence (D2)", () => {
  const issues = syntheticProject(40);
  const early = { startAt: 0, maxResults: 50, total: 4, isLast: false, values: [] };

  it("control: the unchanged metadata finds the missing required acceptance field", async () => {
    const { result } = await run({ issues });
    expect(result.data.status).toBe("complete");
    expect(record(reportOf(result).compliance)).toMatchObject({ requiredFieldRules: "applied" });
    expect(record(reportOf(result).compliance).deviationCount).toBeGreaterThan(0);
  });

  it("refuses an early empty page of the issue types", async () => {
    const rewrite: Rewrite = (path, body) => (path.endsWith("/issuetypes") ? early : body);
    const started = await finished(await run({ issues }, { rewrite }));
    expect(started.result.data.status).toBe("incomplete");
    expect(completenessOf(started.result)).toMatchObject({
      complete: false,
      reason: "read-failed",
      failure: "malformed-payload",
    });
    expect(record(reportOf(started.result).compliance).requiredFieldRules).not.toBe("applied");
  });

  it("refuses an early empty page of a type's field metadata", async () => {
    const rewrite: Rewrite = (path, body) => (path.includes("/issuetypes/") ? early : body);
    const started = await finished(await run({ issues }, { rewrite }));
    expect(started.result.data.status).toBe("incomplete");
    expect(completenessOf(started.result)).toMatchObject({ failure: "malformed-payload" });
    expect(record(reportOf(started.result).compliance).requiredFieldRules).not.toBe("applied");
  });

  const contradicting = { startAt: 0, maxResults: 50, total: 4, isLast: true, values: [] };
  const mistyped = { startAt: 0, maxResults: 50, total: "4", isLast: true, values: [] };
  it.each([
    ["contradicting", "issue types", contradicting, /\/issuetypes$/u],
    ["contradicting", "fields", contradicting, /\/issuetypes\//u],
    ["mistyped", "issue types", mistyped, /\/issuetypes$/u],
    ["mistyped", "fields", mistyped, /\/issuetypes\//u],
  ] as const)("refuses a %s last page at the %s endpoint", async (_kind, _name, page, endpoint) => {
    const rewrite: Rewrite = (path, body) => (endpoint.test(path) ? page : body);
    const started = await finished(await run({ issues }, { rewrite }));
    expect(started.result.data.status).toBe("incomplete");
    expect(completenessOf(started.result)).toMatchObject({ failure: "malformed-payload" });
    expect(record(reportOf(started.result).compliance).requiredFieldRules).not.toBe("applied");
  });

  describe("page coordinates and completion", () => {
    function pages(...bodies: Body[]): JiraReportHttp {
      const queue = [...bodies];
      return {
        request: () => Promise.resolve({ ok: false, reason: "not-found" }),
        getAgileRecord: () => Promise.resolve({ ok: false, reason: "not-found" }),
        getArray: () => Promise.resolve({ ok: false, reason: "not-found" }),
        getRecord: (): ReturnType<JiraReportHttp["getRecord"]> => {
          const body = queue.shift();
          return Promise.resolve(
            body === undefined
              ? { ok: false as const, reason: "not-found" as const }
              : { ok: true as const, body },
          );
        },
      };
    }
    const reasonOf = async (...bodies: Body[]): Promise<string | undefined> =>
      (await loadRequiredFields(pages(...bodies), "REP")).reason;

    it("rejects a page that starts elsewhere than asked, or that proves nothing", async () => {
      expect(await reasonOf({ startAt: 7, total: 1, isLast: true, values: [] })).toBe(
        "malformed-payload",
      );
      expect(await reasonOf({ values: [{ id: "10" }] })).toBe("malformed-payload");
      expect(await reasonOf({ total: -1, values: [{ id: "10" }] })).toBe("malformed-payload");
      expect(await reasonOf({ total: "4", values: [{ id: "10" }] })).toBe("malformed-payload");
      expect(await reasonOf({ startAt: 0, total: 3, isLast: false, values: [] })).toBe(
        "malformed-payload",
      );
      expect(await reasonOf({ startAt: 0, total: 4, isLast: true, values: [] })).toBe(
        "malformed-payload",
      );
      expect(await reasonOf({ startAt: 0, total: 4, isLast: true, values: [{ id: "10" }] })).toBe(
        "malformed-payload",
      );
      expect(await reasonOf({ startAt: 0, total: "4", isLast: true, values: [{ id: "10" }] })).toBe(
        "malformed-payload",
      );
    });

    it("reads a multi-page collection to its total and accepts an empty collection that says so", async () => {
      const read = await loadRequiredFields(
        pages(
          { startAt: 0, total: 2, isLast: false, values: [{ id: "11" }] },
          { startAt: 1, total: 2, isLast: true, values: [{ id: "12" }] },
          { startAt: 0, total: 0, isLast: true, values: [] },
          { startAt: 0, total: 0, isLast: true, values: [] },
        ),
        "REP",
      );
      expect(read.state).toBe("applied");
      const none = await loadRequiredFields(
        pages({ startAt: 0, total: 0, isLast: true, values: [] }),
        "REP",
      );
      expect(none.state).toBe("applied");
    });
  });
});

describe("search pagination evidence must be coherent before a report completes (D3)", () => {
  const issues = syntheticProject(20);
  const withPage =
    (patch: (body: Body) => Body): Rewrite =>
    (path, body) =>
      path === "search" ? patch(body) : body;

  it("control: a numeric total of zero is a complete, empty report", async () => {
    const { result } = await run({ issues: [] });
    expect(result.data.status).toBe("complete");
    expect(completenessOf(result)).toMatchObject({ complete: true, issuesRead: 0, issuesTotal: 0 });
  });

  it.each([
    ["a string total", { total: "181", issues: [] }],
    ["a negative total", { total: -3, issues: [] }],
    ["a fractional total", { total: 1.5, issues: [] }],
    ["a missing total", { total: undefined, issues: [] }],
    ["a page at another offset", { startAt: 40 }],
  ] as const)("does not complete on %s", async (_name, patch) => {
    const { result } = await run(
      { issues },
      { rewrite: withPage((body) => ({ ...body, ...patch })) },
    );
    expect(result.data.status).toBe("incomplete");
    expect(completenessOf(result)).toMatchObject({
      complete: false,
      reason: "read-failed",
      failure: "malformed-payload",
    });
  });

  it("does not complete on a page that holds more issues than the total leaves", async () => {
    const { result } = await run(
      { issues },
      { rewrite: withPage((body) => ({ ...body, total: 3 })) },
    );
    expect(completenessOf(result)).toMatchObject({ complete: false, failure: "malformed-payload" });
  });
});

/** A report that has initialized and read nothing, charged just under the per-report bound. */
async function nearlyFull(
  extraDeps: Partial<JiraReportToolDeps<ManagedMcpInvocationContext>>,
): Promise<{ readonly resume: () => Promise<ManagedMcpToolResult> }> {
  const fixture = fixtureJira({ issues: syntheticProject(30) });
  const store = createJiraReportStore({ now: () => NOW });
  const connection = {
    deployment: "data-center" as const,
    baseUrl: "https://jira.example.invalid/context",
    identity: "credential-1",
    http: fixture.http,
  };
  const deps: JiraReportToolDeps<ManagedMcpInvocationContext> = {
    store,
    owner: () => "chat-1",
    now: () => NOW,
    sleep: () => Promise.resolve(),
    ...extraDeps,
  };
  // A zero slice initializes the report and reads nothing.
  const first = await executeJiraReportTool({ projectKey: "REP" }, CONTEXT, connection, {
    ...deps,
    sliceMs: 0,
  });
  const id = idOf(first);
  const session = store.peek(id, "chat-1");
  if (session === undefined) throw new Error("the report must be resumable");
  session.bytes = JIRA_REPORT_SESSION_MAX_BYTES - 1;
  return { resume: () => executeJiraReportTool({ reportId: id }, CONTEXT, connection, deps) };
}

describe("each report is bounded by its own memory budget through the default path (D5)", () => {
  it("finishes incomplete at the per-report bound, not at the shared store bound", async () => {
    const resumed = await (await nearlyFull({})).resume();
    expect(resumed.data.status).toBe("incomplete");
    expect(completenessOf(resumed)).toMatchObject({ reason: "memory-budget" });
  });

  it("never lets an override raise the bound", async () => {
    const resumed = await (
      await nearlyFull({ memoryBudgetBytes: Number.MAX_SAFE_INTEGER })
    ).resume();
    expect(completenessOf(resumed)).toMatchObject({ reason: "memory-budget" });
  });
});

describe("a rule counts each issue once, the deviations are counted separately (D6)", () => {
  it("counts two empty required fields of one issue as one issue of the rule", async () => {
    const { report } = await run({ issues: syntheticProject(40), requireFixVersions: true });
    if (report === undefined) throw new Error("the report must be complete");
    const rule = report.compliance.byRule.find((item) => item.ruleId === "required-field-empty");
    // Every story lacks fixVersions; the ones without acceptance criteria lack a second field.
    expect(report.compliance.deviationCount).toBeGreaterThan(
      report.compliance.issuesWithDeviations,
    );
    expect(rule?.count).toBe(report.compliance.issuesWithDeviations);
    const markdown = exportJiraReport(report, "markdown").content;
    expect(markdown).toMatch(
      new RegExp(String.raw`\| required.field.empty \| ${String(rule?.count)} \|`, "u"),
    );
    expect(jiraReportCommentText(report)).toContain(
      `Rule required-field-empty: ${String(rule?.count)} issues`,
    );
  });
});

describe("template violations keep their distinct subjects (D4)", () => {
  function template(...rules: readonly string[]): JiraIssueTemplate {
    const parsed = parseJiraIssueTemplate(
      [
        "---",
        "keiko: jira-issue-template",
        "version: 1",
        "project: REP",
        "issueType: Story",
        "activateOn: [edit]",
        ...rules,
        "---",
        "## Context",
        "## Acceptance criteria",
      ].join("\n"),
    );
    if (!parsed.ok) throw new Error("fixture template must parse");
    return parsed.template;
  }

  it("enumerates two missing sections and two missing labels of one issue", async () => {
    const emptyStories = syntheticProject(40).map((issue) =>
      issue.type === "Story" ? { ...issue, description: "" } : issue,
    );
    const { report } = await run(
      { issues: emptyStories, noRequiredFields: true },
      {
        templates: {
          templates: [template("requiredLabels: [reviewed, approved]")],
          unreadable: 0,
        },
      },
    );
    if (report === undefined) throw new Error("the report must be complete");
    const entry = report.compliance.deviations[0];
    expect(entry?.details).toEqual([
      "label-missing: approved",
      "label-missing: reviewed",
      "section-missing: Acceptance criteria",
      "section-missing: Context",
    ]);
    const stories = emptyStories.filter((issue) => issue.type === "Story").length;
    expect(report.compliance.deviationCount).toBe(stories * 4);
    expect(report.compliance.issuesWithDeviations).toBe(stories);
    for (const rule of ["label-missing", "section-missing"])
      expect(report.compliance.byRule.find((item) => item.ruleId === rule)?.count).toBe(stories);
  });
});

describe("labels are never cut before the trace and requirements are read (D7)", () => {
  const filler = Array.from({ length: 64 }, (_, index) => `ordinary-${String(index)}`);
  const withTrace = (issues: readonly FixtureIssue[], labels: readonly string[]): FixtureIssue[] =>
    issues.map((issue) => (issue.key === "REP-1" ? { ...issue, labels } : issue));

  it("covers the requirement whether the trace label comes first or after 64 others", async () => {
    const short = await run(
      { issues: withTrace(syntheticProject(12), ["REQ-004"]) },
      { args: { requirementIds: ["REQ-004"] } },
    );
    const long = await run(
      { issues: withTrace(syntheticProject(12), [...filler, "REQ-004", "keiko:trace"]) },
      { args: { requirementIds: ["REQ-004"] } },
    );
    expect(record(record(reportOf(short.result).coverage).requirements)).toMatchObject({
      covered: 1,
    });
    expect(record(record(reportOf(long.result).coverage).requirements)).toMatchObject({
      covered: 1,
    });
    const row = long.report?.rows.find((item) => item.issue.key === "REP-1");
    expect(row?.issue.labels).toHaveLength(66);
    expect(row?.issue.labels).toContain("keiko:trace");
  });
});

describe("containers the scope does not show hold are disclosed, not asserted away (D8)", () => {
  it("control: a populated project observes its containers and lists the empty epic", async () => {
    const { result } = await run({ issues: syntheticProject(60) });
    expect(record(reportOf(result).coverage)).toMatchObject({ containerRoles: "observed" });
    expect(record(record(reportOf(result).coverage).uncoveredEpics).items).toEqual(["REP-4"]);
  });

  it("states the classification as unobserved when the project holds only epics", async () => {
    const { result, report } = await run({ issues: syntheticProject(4) });
    expect(result.data.status).toBe("complete");
    expect(record(reportOf(result).coverage)).toMatchObject({ containerRoles: "unobserved" });
    const markdown = report === undefined ? "" : exportJiraReport(report, "markdown").content;
    expect(markdown).toContain("Not determinable");
  });

  it("states it when a JQL scope leaves out the children of the epics", async () => {
    const epicsOnly = (): readonly FixtureIssue[] =>
      syntheticProject(60).filter((issue) => issue.type === "Epic");
    const { result } = await run({ issues: syntheticProject(60), select: epicsOnly });
    expect(record(reportOf(result).coverage)).toMatchObject({ containerRoles: "unobserved" });
  });
});

function orphanKeys(result: ManagedMcpToolResult): string[] {
  const items = record(record(reportOf(result).coverage).orphans).items as readonly Body[];
  return items.map((item) => String(item.key));
}

describe("an issue key in a business field is no parent without role evidence (D9)", () => {
  it.each(["REP-1", "REP-10"])(
    "keeps the Story's Epic Link when %s omits that field",
    async (key) => {
      const options = { issues: syntheticProject(12), pageClamp: 3 };
      const control = await run(options);
      const { result, report } = await run(options, {
        rewrite: (path, body) => {
          if (path === "search")
            for (const issue of issuesOf(body))
              if (issue.key === key) Reflect.deleteProperty(fieldsOf(issue), EPIC_LINK);
          return body;
        },
      });
      expect(result.data.status).toBe("complete");
      expect(report?.rows.find((row) => row.issue.key === "REP-5")?.issue.parentKey).toBe("REP-3");
      expect(reportOf(result).coverage).toEqual(reportOf(control.result).coverage);
      expect(reportOf(result).hierarchy).toEqual(reportOf(control.result).hierarchy);
    },
  );

  const issues = syntheticProject(30);
  const mention = (hold: (key: string) => boolean): Rewrite => {
    return (path, body) => {
      if (path !== "search") return body;
      for (const issue of issuesOf(body)) {
        const key = String(issue.key);
        const fields = fieldsOf(issue);
        if (key === "REP-9") fields[DECOY_BLOB] = { key: "REP-1", hasValue: true };
        else if (!hold(key) && DECOY_BLOB in fields) fields[DECOY_BLOB] = null;
      }
      return body;
    };
  };

  it("keeps the orphan an orphan when the field holds other non-key values", async () => {
    const { result } = await run({ issues }, { rewrite: mention(() => true) });
    const orphans = orphanKeys(result);
    expect(orphans).toContain("REP-9");
    expect(record(reportOf(result).hierarchy)).toMatchObject({
      observedFieldCount: 1,
      rejectedFieldCount: 2,
    });
  });

  it("takes the proposal back when the contradicting values come on a later page", async () => {
    const keyNumber = (key: string): number => Number(key.slice(4));
    const { result } = await run(
      { issues, pageClamp: 8 },
      { rewrite: mention((key) => keyNumber(key) >= 20) },
    );
    const orphans = orphanKeys(result);
    expect(orphans).toContain("REP-9");
  });

  it("discloses a field holding one issue key and nothing else as unverified, not as a parent", async () => {
    const { result, report } = await run({ issues }, { rewrite: mention(() => false) });
    // The Epic link field and the business field both rest on the value shape alone.
    expect(record(reportOf(result).hierarchy)).toMatchObject({ inferredFieldCount: 2 });
    expect(report === undefined ? "" : exportJiraReport(report, "markdown").content).toContain(
      "Not verified",
    );
    expect(report === undefined ? "" : jiraReportCommentText(report)).toContain("not verified");
  });

  it("does not count a caller-named field as inferred", async () => {
    const { result } = await run(
      { issues },
      { rewrite: mention(() => false), args: { parentFieldIds: [DECOY_BLOB] } },
    );
    expect(record(reportOf(result).hierarchy)).toMatchObject({ inferredFieldCount: 1 });
  });

  it("honours the field when the caller names it", async () => {
    const { result } = await run(
      { issues },
      { rewrite: mention(() => true), args: { parentFieldIds: [DECOY_BLOB] } },
    );
    const orphans = orphanKeys(result);
    expect(orphans).not.toContain("REP-9");
  });
});

describe("the figures fit the catalog's scalar bound in encoded bytes (D10)", () => {
  const issues = syntheticProject(300);
  const named = (type: string, status: string): Rewrite => {
    return (path, body) => {
      if (path !== "search") return body;
      issuesOf(body).forEach((issue, index) => {
        const number = Number(String(issue.key).slice(4));
        const fields = fieldsOf(issue);
        const issuetype = fields.issuetype as Body;
        issuetype.name = `${type.repeat(48 - 4)}${String(1000 + number)}`;
        (fields.status as Body).name = `${status.repeat(53 - 4)}${String(1000 + index)}`;
      });
      return body;
    };
  };
  const bytesOf = (result: ManagedMcpToolResult): number =>
    Buffer.byteLength(String(reportOf(result).figures));

  it("control: 300 ASCII pairs are shown whole", async () => {
    const { result } = await run({ issues }, { rewrite: named("t", "s") });
    expect(bytesOf(result)).toBeLessThanOrEqual(TOOL_CATALOG_LIMITS.maxStringBytes);
    expect(String(reportOf(result).figures)).not.toContain("more not shown");
  });

  it("cuts multibyte pairs by encoded size and says how many it left out", async () => {
    const { result } = await run({ issues }, { rewrite: named("\u6f22", "\u72b6") });
    expect(result.data.status).toBe("complete");
    const figures = String(reportOf(result).figures);
    expect(bytesOf(result)).toBeLessThanOrEqual(TOOL_CATALOG_LIMITS.maxStringBytes);
    expect(Buffer.byteLength(JSON.stringify(result.data))).toBeLessThanOrEqual(
      JIRA_REPORT_RESULT_BYTES_MAX,
    );
    const shown = figures.split("\n").filter((entry) => entry.includes("\u72b6")).length;
    expect(shown).toBeLessThan(300);
    expect(figures).toContain(`(${String(300 - shown)} more not shown; page section statuses)`);
  });
});

describe("one denominator counts every issue a contributing rule judged (D11)", () => {
  const issues = syntheticProject(60);
  const epicTemplate = (): JiraIssueTemplateSet => {
    const parsed = parseJiraIssueTemplate(
      "---\nkeiko: jira-issue-template\nversion: 1\nproject: REP\nissueType: Epic\nactivateOn: [edit]\nsummaryMinLength: 1\n---\n## Context\n",
    );
    if (!parsed.ok) throw new Error("fixture template must parse");
    return { templates: [parsed.template], unreadable: 0 };
  };
  const completed = (report: JiraReport | undefined): JiraReport => {
    if (report === undefined) throw new Error("the report must be complete");
    return report;
  };

  it("control: without a template the required-field rules judge all sixty", async () => {
    const { report } = await run({ issues });
    expect(completed(report).compliance).toMatchObject({
      issuesJudged: 60,
      issuesWithDeviations: 6,
    });
  });

  it("keeps the Stories judged by required fields in the denominator beside an Epic template", async () => {
    const { report } = await run({ issues }, { templates: epicTemplate() });
    const compliance = completed(report).compliance;
    expect(compliance).toMatchObject({ checker: "applied", issuesChecked: 4, issuesJudged: 60 });
    expect(compliance.issuesWithDeviations).toBeLessThanOrEqual(compliance.issuesJudged);
    const deviating = String(compliance.issuesWithDeviations);
    expect(compliance.issuesWithDeviations).toBeGreaterThanOrEqual(6);
    expect(jiraReportCommentText(completed(report))).toContain(`${deviating} of 60 issues deviate`);
    expect(exportJiraReport(completed(report), "markdown").content).toContain(
      `60 issues judged, ${deviating} with deviations`,
    );
  });
});

describe("a section page keeps the envelope the report card reads (D12)", () => {
  const issues = syntheticProject(40);
  const unreadable: JiraIssueTemplateSet = { templates: [], unreadable: 1 };

  it("carries progress and exports on a first call that names a section", async () => {
    const summary = await run({ issues });
    const { result } = await run({ issues }, { args: { section: "comment" } });
    expect(record(result.data.progress)).toEqual(record(summary.result.data.progress));
    expect(result.data.exports).toEqual(summary.result.data.exports);
  });

  it("carries them on an incomplete report, whose reason the page still states", async () => {
    const { result } = await run(
      { issues },
      { args: { section: "orphans" }, templates: unreadable },
    );
    expect(result.data.status).toBe("incomplete");
    expect(record(result.data.progress)).toMatchObject({ issuesRead: 40 });
    expect(result.data.exports).toEqual(["markdown", "csv"]);
    expect(completenessOf(result)).toMatchObject({
      complete: false,
      reason: "template-unreadable",
    });
  });

  it("carries them on a continued section page", async () => {
    const started = await run({ issues }, { args: { section: "deviations", maxResults: 2 } });
    const next = await started.call({
      reportId: idOf(started.result),
      section: "deviations",
      startAt: 2,
      maxResults: 2,
    });
    expect(record(next.data.progress)).toMatchObject({ issuesRead: 40 });
    expect(next.data.exports).toEqual(["markdown", "csv"]);
    expect(record(next.data.section)).toMatchObject({ name: "deviations", startAt: 2 });
  });
});
