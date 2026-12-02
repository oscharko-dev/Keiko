import { describe, expect, it, vi } from "vitest";
import { parseJiraIssueTemplate } from "@oscharko-dev/keiko-contracts/runtime/atlassian-connectors";
import type { AtlassianHttpBodyPort, AtlassianHttpBodyResult } from "./atlassian-http-port.js";
import {
  checkJiraManagedMutationTemplates,
  executeJiraManagedMutation,
} from "./jira-managed-mutations.js";
import type { JiraIssueTemplateSet } from "./jira-managed-template-gate.js";

function response(body: unknown, status = 200): AtlassianHttpBodyResult {
  const bodyText = body === undefined ? "" : JSON.stringify(body);
  return {
    kind: "response",
    status,
    bodyText,
    bodyBytes: Buffer.byteLength(bodyText),
    truncated: false,
  };
}
function mutationResponse(
  path: string,
  bodyJson: string | undefined,
  epic: object,
): AtlassianHttpBodyResult {
  return path.endsWith("/issue")
    ? response(undefined, 204)
    : response({ ...epic, ...JSON.parse(bodyJson ?? "{}") });
}
interface NativeSprintHistory {
  readonly agile: unknown;
  readonly coreIssueId?: string;
  readonly core: unknown;
}
function fixtureIssueResponse(
  url: URL,
  input: {
    readonly summary: string;
    readonly inBacklog: boolean;
    readonly sprint: object;
    readonly sprintHistory: NativeSprintHistory | undefined;
  },
): AtlassianHttpBodyResult {
  const { summary, inBacklog, sprint, sprintHistory } = input;
  const key = url.pathname.split("/").at(-1);
  const fields = url.searchParams.get("fields");
  if (sprintHistory !== undefined && fields === "customfield_10000")
    return response({
      id: sprintHistory.coreIssueId ?? "12",
      key,
      fields: { customfield_10000: sprintHistory.core },
    });
  if (url.pathname.includes("/rest/api/2/issue/"))
    return response({
      id: "12",
      key,
      fields: {
        project: { key: "APP" },
        issuetype: { id: "1", name: "Story" },
        summary,
        description: "",
        labels: [],
        issuelinks: [],
        customfield_10000: inBacklog ? [] : ["existing"],
      },
    });
  if (sprintHistory !== undefined && fields?.includes("closedSprints") === true)
    return response({ id: "12", key, fields: sprintHistory.agile });
  return response({
    id: "12",
    key,
    fields: {
      sprint: inBacklog ? null : sprint,
      closedSprints: [],
      epic: { id: 11, key: "APP-11" },
    },
  });
}

function fixture(
  summary: string,
  sprintRequired = false,
  unreadable = 0,
  sprintHistory?: NativeSprintHistory,
): {
  readonly http: ReturnType<typeof vi.fn<AtlassianHttpBodyPort>>;
  readonly run: (
    operation: Parameters<typeof executeJiraManagedMutation>[0],
    args: Parameters<typeof executeJiraManagedMutation>[1],
  ) => ReturnType<typeof executeJiraManagedMutation>;
  readonly check: (
    operation: Parameters<typeof executeJiraManagedMutation>[0],
    args: Parameters<typeof executeJiraManagedMutation>[1],
  ) => ReturnType<typeof checkJiraManagedMutationTemplates>;
} {
  const parsed = parseJiraIssueTemplate(
    [
      "---",
      "keiko: jira-issue-template",
      "version: 1",
      "project: APP",
      "issueType: Story",
      "activateOn: [edit]",
      "summaryPattern: ^Approved",
      ...(sprintRequired ? ["requiredFields: [Sprint]"] : []),
      "---",
      "",
    ].join("\n"),
  );
  if (!parsed.ok) throw new TypeError("Fixture template must parse");
  const sprint = { id: 9, name: "Next", state: "future" };
  const epic = { id: 11, key: "APP-11", name: "Delivery", summary, done: false };
  let inBacklog = false;
  const http = vi.fn<AtlassianHttpBodyPort>((request) => {
    const url = new URL(request.url);
    const path = url.pathname;
    if (request.method === "POST") {
      if (path.endsWith("/backlog/issue")) inBacklog = true;
      return Promise.resolve(mutationResponse(path, request.bodyJson, epic));
    }
    if (path.endsWith("/rest/api/2/field"))
      return Promise.resolve(
        response([
          {
            id: "customfield_10000",
            name: "Sprint",
            schema: { custom: "com.pyxis.greenhopper.jira:gh-sprint" },
          },
          {
            id: "customfield_10001",
            name: "Epic Link",
            schema: { custom: "com.pyxis.greenhopper.jira:gh-epic-link" },
          },
        ]),
      );
    if (path.endsWith("/sprint/9")) return Promise.resolve(response(sprint));
    if (path.endsWith("/epic/APP-11")) return Promise.resolve(response(epic));
    if (path.includes("/rest/api/2/issue/") || path.includes("/rest/agile/1.0/issue/"))
      return Promise.resolve(
        fixtureIssueResponse(url, { summary, inBacklog, sprint, sprintHistory }),
      );
    return Promise.resolve(response({}, 404));
  });
  const context = {
    invocationId: "agile-template",
    correlationId: "synthetic",
    signal: new AbortController().signal,
    beforeEffect: (): boolean => true,
  };
  const connection = {
    deployment: "data-center" as const,
    baseUrl: "https://jira.example.invalid/context",
    http,
    issueTemplates: (): JiraIssueTemplateSet => ({
      templates: unreadable > 0 ? [] : [parsed.template],
      unreadable,
    }),
  };
  return {
    http,
    run: (operation, args) => executeJiraManagedMutation(operation, args, context, connection),
    check: (operation, args) =>
      checkJiraManagedMutationTemplates(operation, args, context, connection),
  };
}

describe("Agile issue changes retain the existing issue-template gate", () => {
  it("refuses an epic's proposed summary before POST and permits its corrected summary", async () => {
    const blocked = fixture("Approved existing");
    expect(
      await blocked.run("jira.epic-update", { epicIdOrKey: "APP-11", summary: "Wrong" }),
    ).toMatchObject({
      ok: false,
      reason: "field-validation",
      violations: [{ ruleId: "summary-pattern" }],
    });
    expect(blocked.http.mock.calls.filter(([request]) => request.method === "POST")).toHaveLength(
      0,
    );
    const corrected = fixture("Approved correction");
    expect(
      await corrected.run("jira.epic-update", {
        epicIdOrKey: "APP-11",
        summary: "Approved correction",
      }),
    ).toMatchObject({ ok: true });
    expect(corrected.http.mock.calls.filter(([request]) => request.method === "POST")).toHaveLength(
      1,
    );
  });
  // #4354: moving an issue touches its sprint or epic field only. A summary rule the issue already
  // broke does not block the move; the move itself is still judged against the Sprint rule below.
  it.each(["jira.sprint-move-issues", "jira.epic-move-issues"] as const)(
    "moves an issue that already breaks a rule in an untouched field for %s",
    async (operation) => {
      const args =
        operation === "jira.sprint-move-issues"
          ? { sprintId: "9", issues: ["APP-12"] }
          : { epicIdOrKey: "APP-11", issues: ["APP-12"] };
      const existing = fixture("Wrong");
      expect(await existing.run(operation, args)).toMatchObject({ ok: true });
      expect(
        existing.http.mock.calls.filter(([request]) => request.method === "POST"),
      ).toHaveLength(1);
      const corrected = fixture("Approved membership");
      expect(await corrected.run(operation, args)).toMatchObject({ ok: true });
    },
  );
  // #4354: each membership operation is held back before its POST when the saved template library
  // cannot be read in full; it never moves an issue under rules it could not check.
  it.each([
    "jira.sprint-move-issues",
    "jira.epic-move-issues",
    "jira.backlog-move-issues",
  ] as const)("%s refuses an unreadable template library before any POST", async (operation) => {
    const args =
      operation === "jira.sprint-move-issues"
        ? { sprintId: "9", issues: ["APP-12"] }
        : operation === "jira.epic-move-issues"
          ? { epicIdOrKey: "APP-11", issues: ["APP-12"] }
          : { issues: ["APP-12"] };
    const f = fixture("Approved membership", false, 1);
    expect(await f.run(operation, args)).toMatchObject({
      ok: false,
      violations: [{ ruleId: "template-unreadable" }],
    });
    expect(f.http.mock.calls.filter(([request]) => request.method === "POST")).toHaveLength(0);
  });
  it("judges backlog's planned removal rather than the old nonempty Sprint field", async () => {
    const f = fixture("Approved backlog", true);
    expect(await f.run("jira.backlog-move-issues", { issues: ["APP-12"] })).toMatchObject({
      ok: false,
      reason: "field-validation",
      violations: [{ ruleId: "field-missing", subject: "Sprint" }],
    });
    expect(f.http.mock.calls.filter(([request]) => request.method === "POST")).toHaveLength(0);
    const corrected = fixture("Approved backlog");
    expect(await corrected.run("jira.backlog-move-issues", { issues: ["APP-12"] })).toMatchObject({
      ok: true,
    });
    expect(corrected.http.mock.calls.filter(([request]) => request.method === "POST")).toHaveLength(
      1,
    );
  });
  it("uses the same template admission in the dry run without any effect", async () => {
    const f = fixture("Approved existing");
    expect(
      await f.check("jira.epic-update", { epicIdOrKey: "APP-11", summary: "Wrong" }),
    ).toMatchObject({ ok: false, reason: "field-validation" });
    expect(
      await f.check("jira.epic-update", { epicIdOrKey: "APP-11", summary: "Approved correction" }),
    ).toEqual({ ok: true });
    expect(f.http.mock.calls.filter(([request]) => request.method === "POST")).toHaveLength(0);
  });
});

it("bounds parallel issue-template reads and finishes every admission before the batch effect", async () => {
  const f = fixture("Approved issue");
  const original = f.http.getMockImplementation();
  if (original === undefined) throw new TypeError("Missing fixture transport");
  let active = 0;
  let peakBeforeEffect = 0;
  let written = false;
  f.http.mockImplementation(async (request) => {
    if (request.method === "POST") {
      expect(active).toBe(0);
      written = true;
    }
    if (request.method !== "GET" || !request.url.includes("/issue/")) return original(request);
    active += 1;
    if (!written) peakBeforeEffect = Math.max(peakBeforeEffect, active);
    await Promise.resolve();
    const result = await original(request);
    active -= 1;
    return result;
  });
  const issues = Array.from({ length: 9 }, (_, index) => `APP-${String(index + 1)}`);
  expect(await f.run("jira.backlog-move-issues", { issues })).toMatchObject({ ok: true });
  expect(peakBeforeEffect).toBe(4);
  expect(f.http.mock.calls.filter(([request]) => request.method === "POST")).toHaveLength(1);
});

const ACTIVE_SPRINT = { id: 8, name: "Current", state: "active" };
const ACTIVE_LEGACY_ENTRY =
  "com.atlassian.greenhopper.service.sprint.Sprint@aa[id=8,name=Current,state=ACTIVE]";
const MOVE_TO_NEXT = { sprintId: "9", issues: ["APP-12"] };

it.each([
  { agile: null, core: null },
  { agile: {}, core: [] },
  { agile: { sprint: ACTIVE_SPRINT }, core: [ACTIVE_LEGACY_ENTRY] },
  { agile: { sprint: ACTIVE_SPRINT }, core: [ACTIVE_SPRINT] },
])(
  "admits a native sprint move when the core fields prove absent history: %#",
  async (sprintHistory) => {
    const f = fixture("Approved existing", true, 0, sprintHistory);
    await expect(f.run("jira.sprint-move-issues", MOVE_TO_NEXT)).resolves.toMatchObject({
      ok: true,
    });
    expect(f.http.mock.calls.filter(([request]) => request.method === "POST")).toHaveLength(1);
  },
);

it.each([
  { agile: null, core: undefined },
  { agile: null, core: null, coreIssueId: "13" },
  { agile: "malformed", core: null },
  { agile: [], core: null },
  { agile: { sprint: ACTIVE_SPRINT }, core: null },
  { agile: { sprint: ACTIVE_SPRINT }, core: [ACTIVE_LEGACY_ENTRY, "unknown"] },
  { agile: { sprint: ACTIVE_SPRINT }, core: [ACTIVE_LEGACY_ENTRY.replace("id=8", "id=7")] },
  {
    agile: { sprint: ACTIVE_SPRINT },
    core: [ACTIVE_LEGACY_ENTRY.replace("state=ACTIVE", "state=CLOSED")],
  },
  {
    agile: { sprint: ACTIVE_SPRINT },
    core: [ACTIVE_LEGACY_ENTRY.replace("id=8", "id=wrong,id=8")],
  },
  {
    agile: { sprint: ACTIVE_SPRINT },
    core: [ACTIVE_LEGACY_ENTRY.replace("state=ACTIVE", "state=,state=ACTIVE")],
  },
  { agile: { closedSprints: "malformed" }, core: null },
])("refuses an ambiguous or contradictory history without dispatch: %#", async (sprintHistory) => {
  const f = fixture("Approved existing", true, 0, sprintHistory);
  await expect(f.run("jira.sprint-move-issues", MOVE_TO_NEXT)).resolves.toMatchObject({
    ok: false,
    reason: "field-validation",
    violations: [{ ruleId: "template-unreadable" }],
  });
  expect(f.http.mock.calls.filter(([request]) => request.method === "POST")).toHaveLength(0);
});

it("still refuses backlog removal when the active template requires sprint membership", async () => {
  const f = fixture("Approved existing", true, 0, {
    agile: { sprint: ACTIVE_SPRINT },
    core: [ACTIVE_LEGACY_ENTRY],
  });
  await expect(
    f.run("jira.backlog-move-issues", { issues: MOVE_TO_NEXT.issues }),
  ).resolves.toMatchObject({
    ok: false,
    reason: "field-validation",
    violations: [{ ruleId: "field-missing", subject: "Sprint" }],
  });
  expect(f.http.mock.calls.filter(([request]) => request.method === "POST")).toHaveLength(0);
});
