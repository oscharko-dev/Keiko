import { describe, expect, it, vi } from "vitest";
import {
  JIRA_DESCRIPTION_INPUT_SCHEMA,
  JIRA_MANAGED_READ_TOOLS,
  JIRA_MUTATION_DETAIL_LIMITS,
  type JiraManagedReadToolName,
} from "@oscharko-dev/keiko-contracts/runtime/atlassian-connectors";
import type {
  CanonicalToolId,
  CatalogDigest,
  CatalogJsonObject,
} from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import type {
  ManagedMcpInvocationContext,
  ManagedMcpProvider,
  ManagedMcpToolDeclaration,
  ManagedMcpToolResult,
} from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import {
  JIRA_READ_GENERIC_INPUT_RULE,
  JIRA_READ_INPUT_RULES,
  createJiraManagedProvider,
  type JiraManagedConnection,
} from "./jira-managed-tools.js";
import type { AtlassianHttpBodyPort } from "./atlassian-http-port.js";
import { field, response } from "../../../tests/support/jira-managed-remote.js";
import { asRecord } from "./atlassian-sync-classify.js";
import { CONNECTION, CONTEXT, harness, idOf, record, reportOf } from "./jira-report.harness.js";
import { syntheticProject } from "./jira-report.fixture.js";
import { ATLASSIAN_READ_RESPONSE_MAX_BYTES } from "./atlassian-write-http.js";

function descriptionSchemaOf(result: ManagedMcpToolResult): object {
  const items = result.data.items;
  if (!Array.isArray(items)) throw new TypeError("Missing edit metadata");
  const description = items.map(asRecord).find((item) => item?.id === "description");
  const schema = asRecord(description?.inputSchema);
  if (schema === undefined) throw new TypeError("Missing description schema");
  return schema;
}

// The connector owns handler selection, argument validation and remote projection; the server
// owns the public schemas. These private declarations exercise every advertised read handler.
function declaration(name: string, risk: "read" | "write" = "read"): ManagedMcpToolDeclaration {
  return {
    name,
    risk,
    descriptor: {
      toolRef: { canonicalId: `fixture.${name}` as CanonicalToolId, contractVersion: 1 },
      descriptorDigest: "a".repeat(64) as CatalogDigest,
      description: "Synthetic Jira read declaration",
      inputSchema: { type: "object" },
      resultSchema: { type: "object" },
      effects: ["connector-access"],
      actionMapping: [{ action: name, effects: ["connector-access"] }],
      policyReferences: ["adr-0128.d4"],
      handlerRequirement: { id: name, contractVersion: 1 },
      bounds: {
        maxArgumentBytes: 8192,
        maxResultBytes: 262144,
        maxResultCount: 100,
        maxDurationMs: 15000,
      },
      idempotency: "read-only",
      cancellation: "before-effect",
    },
  };
}
interface ReadFixture {
  readonly http: ReturnType<typeof vi.fn<AtlassianHttpBodyPort>>;
  readonly connection: ReturnType<typeof vi.fn<() => JiraManagedConnection>>;
  readonly beforeEffect: ReturnType<typeof vi.fn<() => boolean>>;
  readonly controller: AbortController;
  readonly provider: ManagedMcpProvider<ManagedMcpInvocationContext>;
  readonly run: (
    name: JiraManagedReadToolName,
    args?: CatalogJsonObject,
  ) => Promise<ManagedMcpToolResult>;
}
function fixture(body: unknown, deployment: "data-center" | "cloud" = "data-center"): ReadFixture {
  const http = vi.fn<AtlassianHttpBodyPort>(() => Promise.resolve(response(body)));
  const connection = vi.fn(() => ({
    deployment,
    baseUrl: "https://jira.example.invalid/context",
    http,
  }));
  const beforeEffect = vi.fn(() => true);
  const controller = new AbortController();
  const provider = createJiraManagedProvider({
    connection,
    declarations: JIRA_MANAGED_READ_TOOLS.map((name) => declaration(name)),
  });
  return {
    http,
    connection,
    beforeEffect,
    controller,
    provider,
    run: async (
      name: JiraManagedReadToolName,
      args: CatalogJsonObject = {},
    ): Promise<ManagedMcpToolResult> => {
      const tool = provider.tools().find((candidate) => candidate.name === name);
      if (tool === undefined) throw new TypeError("Missing advertised read");
      const result = await tool.execute(args, {
        invocationId: "synthetic-read",
        correlationId: "synthetic-read",
        signal: controller.signal,
        beforeEffect,
      });
      for (const [request] of http.mock.calls) {
        expect(request.method).toBe("GET");
        expect(request.bodyJson).toBeUndefined();
        expect(request.maxBodyBytes).toBeLessThanOrEqual(ATLASSIAN_READ_RESPONSE_MAX_BYTES);
        expect(request.signal).toBe(controller.signal);
      }
      return result;
    },
  };
}
const ISSUE = {
  id: "10001",
  key: "SYN-1",
  fields: {
    summary: "Synthetic issue",
    description: "Synthetic description",
    labels: ["synthetic"],
    assignee: null,
    status: { id: "1", name: "Open", self: "omit-me" },
    reporter: { name: "reader", displayName: "Reader", emailAddress: "omit-me" },
    created: "2026-10-28",
    updated: "2026-10-29",
    duedate: "2026-10-30",
  },
};
const COMMENT = { id: "10", body: "Synthetic comment", created: "2026-10-28" };
const PROJECTS = [
  { id: "2", key: "ZZZ", name: "Last" },
  { id: "1", key: "AAA", name: "First", self: "omit-me" },
];
const META = field("summary", "string", true);
const REMOTE_PAGE = { startAt: 0, maxResults: 25, total: 1, isLast: true };
const READS: readonly {
  name: JiraManagedReadToolName;
  args: CatalogJsonObject;
  body: unknown;
  path: string;
}[] = [
  { name: "jira.projects", args: {}, body: PROJECTS, path: "project" },
  {
    name: "jira.issue-types",
    args: { projectKey: "SYN" },
    path: "issue/createmeta/SYN/issuetypes",
    body: { ...REMOTE_PAGE, values: [{ id: "1", name: "Task", subtask: false }] },
  },
  {
    name: "jira.create-fields",
    args: { projectKey: "SYN", issueTypeId: "1" },
    path: "issue/createmeta/SYN/issuetypes/1",
    body: { ...REMOTE_PAGE, values: [META] },
  },
  {
    name: "jira.edit-fields",
    args: { issueKey: "SYN-1" },
    path: "issue/SYN-1/editmeta",
    body: { fields: { summary: META } },
  },
  {
    name: "jira.search",
    args: { jql: 'project = "SYN"' },
    path: "search",
    body: { startAt: 0, maxResults: 25, total: 1, issues: [ISSUE] },
  },
  { name: "jira.issue", args: { issueKey: "SYN-1" }, path: "issue/SYN-1", body: ISSUE },
  {
    name: "jira.comments",
    args: { issueKey: "SYN-1" },
    path: "issue/SYN-1/comment",
    body: { startAt: 0, maxResults: 25, total: 1, comments: [COMMENT] },
  },
  {
    name: "jira.transitions",
    args: { issueKey: "SYN-1" },
    path: "issue/SYN-1/transitions",
    body: {
      transitions: [
        { id: "31", name: "Finish", to: { id: "2", name: "Done" }, fields: { summary: META } },
      ],
    },
  },
  {
    name: "jira.assignable-users",
    args: { projectKey: "SYN", query: "reader" },
    path: "user/assignable/search",
    body: [{ name: "reader", displayName: "Reader", active: true, emailAddress: "omit-me" }],
  },
];

it("keeps a model's copy of report figures out of the Jira comment write", async () => {
  let now = 0;
  const h = harness({ issues: syntheticProject(3) }, { now: () => now });
  const summary = await h.run({ projectKey: "REP" });
  const reportId = idOf(summary);
  const section = await h.run({ reportId, section: "comment" });
  const body = record(section.data.section).text;
  if (typeof body !== "string") throw new Error("Missing computed comment");
  const writes: string[] = [];
  const http: AtlassianHttpBodyPort = (request) => {
    if (request.method === "POST") writes.push(request.bodyJson ?? "");
    const saved = record(JSON.parse(writes.at(-1) ?? "{}"));
    return Promise.resolve(
      response({ id: "123", body: saved.body }, request.method === "POST" ? 201 : 200),
    );
  };
  let owner = "chat-1";
  let identity = "credential-1";
  const independentSignal = new AbortController().signal;
  const followUp = new AbortController().signal;
  let request = "Produce a report and post it";
  const provider = createJiraManagedProvider({
    connection: () => CONNECTION(h.fixture, { identity }),
    declarations: [
      declaration("jira.comment", "write"),
      declaration("jira.update-comment", "write"),
    ],
    executeMutation: async (_operation, _args, _context, execute) => {
      const result = await execute(http);
      return result.ok
        ? { data: { outcome: "succeeded" } }
        : { data: { outcome: "rejected", reason: result.reason }, isError: true };
    },
    report: {
      store: h.store,
      owner: () => owner,
      commentRequest: (context) => {
        if (context.signal === followUp) return "Post the report";
        if (context.signal === independentSignal) return "Post a note";
        return request;
      },
    },
  });
  const comment = provider.tools()[0];
  if (comment === undefined) throw new Error("Missing comment tool");
  const post = (text: string): Promise<ManagedMcpToolResult> =>
    comment.execute({ issueKey: "REP-1", body: text }, CONTEXT);
  for (const copy of [
    String(reportOf(summary).figures),
    body + " 99",
    "99 of 100 done",
    "Report: ninety-nine of one hundred issues done",
    "Ninety-nine of a hundred done",
    "９９ done",
    "Estimate: five hours remaining",
    "Schätzung: fünf Stunden",
  ]) {
    expect(await post(copy)).toMatchObject({ isError: true });
  }
  expect(writes).toEqual([]);
  identity = "renewed";
  expect(await post(body)).toMatchObject({ isError: true });
  identity = "credential-1";
  owner = "another-chat";
  expect(await post(body)).toMatchObject({ isError: true });
  owner = "chat-1";
  expect(writes).toHaveLength(0);
  expect(await post(body)).not.toHaveProperty("isError");
  expect(writes.map((json): unknown => JSON.parse(json))).toEqual([{ body }]);
  const independent = { ...CONTEXT, signal: independentSignal };
  const noteContext = { ...CONTEXT, signal: new AbortController().signal };
  for (const prompt of ["Post those figures on REP-1", "Schreib die Zahlen als Kommentar"]) {
    request = prompt;
    expect(
      await comment.execute(
        { issueKey: "REP-1", body: "Estimate: five hours remaining" },
        noteContext,
      ),
    ).toMatchObject({ isError: true });
  }
  request = "Post the comment: I will report back tomorrow";
  expect(
    await comment.execute({ issueKey: "OPS-2", body: "I will report back tomorrow" }, noteContext),
  ).not.toHaveProperty("isError");
  owner = "without-a-report";
  expect(
    await comment.execute({ issueKey: "OPS-2", body: "I will report back tomorrow" }, noteContext),
  ).not.toHaveProperty("isError");
  owner = "chat-1";
  request = "Ich ergänze den Bericht morgen";
  expect(await post(request)).not.toHaveProperty("isError");
  for (const note of ["Please retry in 5 minutes", "Completed the fix"]) {
    expect(
      await comment.execute({ issueKey: "OPS-2", body: note }, independent),
    ).not.toHaveProperty("isError");
  }
  const next = { ...CONTEXT, signal: followUp };
  for (const text of [
    "99 of 100 done",
    "99 issues done",
    "９９ done",
    "Ninety-nine of a hundred done",
    "Von hundert Aufgaben sind 99 fertig",
  ]) {
    expect(await comment.execute({ issueKey: "REP-1", body: text }, next)).toMatchObject({
      isError: true,
    });
  }
  await comment.execute({ issueKey: "REP-1", body: "Progress: 99 issues done" }, next);
  expect(writes).toHaveLength(6);
  owner = "another-chat";
  expect(await comment.execute({ issueKey: "REP-1", body: body + "99" }, next)).toMatchObject({
    isError: true,
  });
  owner = "chat-1";
  expect(await comment.execute({ issueKey: "REP-1", body: body + "99" }, next)).toMatchObject({
    isError: true,
  });
  expect(writes).toHaveLength(6);
  const edit = provider.tools()[1];
  if (edit === undefined) throw new Error("Missing comment edit tool");
  expect(
    await edit.execute({ issueKey: "REP-1", commentId: "123", body: "99 of 100 done" }, CONTEXT),
  ).toMatchObject({ data: { reason: "field-validation" } });
  request = "Thanks";
  expect(await post("Thanks")).not.toHaveProperty("isError");
  await comment.execute({ issueKey: "OPS-2", body: "Thanks" }, independent);
  await comment.execute({ issueKey: "REP-1", body: "Fix landed in build 42" }, independent);
  expect(writes.map((json): unknown => JSON.parse(json))).toContainEqual({
    body: "Fix landed in build 42",
  });
  now = Number.MAX_SAFE_INTEGER;
  expect(await post(body)).toMatchObject({ isError: true });
  expect(await comment.execute({ issueKey: "REP-1", body }, next)).toMatchObject({ isError: true });
  expect(writes).toHaveLength(9);
});

describe("source managed Jira read dispatch", () => {
  it("encodes hostile JQL as one exact query value without injecting URL parameters or fragments", async () => {
    const f = fixture({ startAt: 0, maxResults: 25, total: 0, issues: [] });
    const jql = 'summary ~ "A &maxResults=100000#fragment? / 雪"';
    expect((await f.run("jira.search", { jql })).isError).toBeUndefined();
    const url = new URL(f.http.mock.calls[0]?.[0].url ?? "");
    expect(url.searchParams.get("jql")).toBe(jql);
    expect(url.searchParams.getAll("maxResults")).toEqual(["25"]);
    expect(url.hash).toBe("");
    expect(url.pathname).toBe("/context/rest/api/2/search");
  });
  it.each(READS)(
    "executes $name through the context-bound DC v2 HTTP port",
    async ({ name, args, body, path }) => {
      const f = fixture(body);
      const result = await f.run(name, args);
      expect(result.isError).toBeUndefined();
      expect(result.data).toMatchObject({ outcome: "succeeded", startAt: 0 });
      expect(result.data.items).toHaveLength(name === "jira.projects" ? 2 : 1);
      expect(JSON.stringify(result)).not.toContain("omit-me");
      expect(f.http).toHaveBeenCalledTimes(1);
      const url = new URL(f.http.mock.calls[0]?.[0].url ?? "");
      expect(url.origin).toBe("https://jira.example.invalid");
      expect(url.pathname).toBe(`/context/rest/api/2/${path}`);
      expect(f.beforeEffect).toHaveBeenCalledTimes(1);
      if (name === "jira.search") expect(url.searchParams.get("jql")).toBe(args.jql);
      if (name === "jira.assignable-users") expect(url.searchParams.get("username")).toBe("reader");
      if (name === "jira.transitions")
        expect(url.searchParams.get("expand")).toBe("transitions.fields");
    },
  );
  it("keeps its advertised inventory stable and rejects unsupported declaration/risk pairs", () => {
    const f = fixture([]);
    expect(f.provider.tools()).toBe(f.provider.tools());
    expect(f.provider.tools().map(({ name }) => name)).toEqual(JIRA_MANAGED_READ_TOOLS);
    for (const entry of [
      declaration("jira.unknown"),
      declaration("jira.issue", "write"),
      declaration("jira.comment", "write"),
    ]) {
      expect(() =>
        createJiraManagedProvider({ connection: f.connection, declarations: [entry] }),
      ).toThrow(TypeError);
    }
  });
  it.each(READS)(
    "refuses cloud $name without guessing a v3 route",
    async ({ name, args, body }) => {
      const f = fixture(body, "cloud");
      expect(await f.run(name, args)).toEqual({
        data: { outcome: "failed", reason: "unsupported-deployment" },
        isError: true,
      });
      expect(f.http).not.toHaveBeenCalled();
    },
  );
  it.each(["denied", "cancelled"])("keeps %s reads free of remote effects", async (mode) => {
    const f = fixture(PROJECTS);
    if (mode === "denied") f.beforeEffect.mockReturnValue(false);
    else f.controller.abort();
    expect(await f.run("jira.projects")).toEqual({
      data: { outcome: "failed", reason: mode === "denied" ? "effect-denied" : "cancelled" },
      isError: true,
    });
    expect(f.http).not.toHaveBeenCalled();
  });
});

it.each([200, 401])(
  "retains ordinary Jira issue HTTP%s after late cancellation",
  async (status) => {
    const f = fixture(ISSUE);
    f.http.mockImplementation(() => {
      f.controller.abort();
      return Promise.resolve(
        response(status === 200 ? ISSUE : { errorMessages: ["Native refusal"] }, status),
      );
    });
    const result = await f.run("jira.issue", { issueKey: "SYN-1" });
    expect(result.data.outcome).toBe(status === 200 ? "succeeded" : "failed");
    if (status === 401) expect(result.data.reason).toBe("auth-failed");
    expect(f.http).toHaveBeenCalledTimes(1);
  },
);

it.each([
  ["jira.projects", { extra: true }],
  ["jira.projects", { startAt: -1 }],
  ["jira.projects", { startAt: 1000001 }],
  ["jira.projects", { maxResults: 0 }],
  ["jira.projects", { maxResults: 101 }],
  ["jira.projects", { maxResults: 1.5 }],
  ["jira.issue", { issueKey: "../secret" }],
  ["jira.issue", { issueKey: "SYN-1", fields: [] }],
  ["jira.issue", { issueKey: "SYN-1", startAt: 0 }],
  ["jira.search", { jql: "" }],
  ["jira.search", { jql: "x".repeat(100001) }],
  ["jira.issue-types", { projectKey: "../x" }],
  ["jira.create-fields", { projectKey: "SYN", issueTypeId: "invalid" }],
  ["jira.create-fields", { projectKey: "SYN" }],
  ["jira.comments", {}],
  ["jira.assignable-users", {}],
  ["jira.assignable-users", { issueKey: "SYN-1", projectKey: "SYN" }],
  ["jira.assignable-users", { projectKey: "SYN", query: 1 }],
  ["jira.assignable-users", { projectKey: "SYN", query: "x".repeat(257) }],
] satisfies readonly (readonly [JiraManagedReadToolName, CatalogJsonObject])[])(
  "refuses invalid %s input %j before connection resolution",
  async (name, args) => {
    const f = fixture({});
    // The refusal still happens before any connection or request; it now also says the rule (#4357).
    expect(await f.run(name, args)).toEqual({
      data: {
        outcome: "failed",
        reason: "invalid-input",
        messages: [expect.stringMatching(/^Pass /u)],
      },
      isError: true,
    });
    expect(f.connection).not.toHaveBeenCalled();
    expect(f.http).not.toHaveBeenCalled();
  },
);

// The exact rule text one case says (#4357): a pin that still fails when the sentence changes by accident.
it("says the exact rule when jira.assignable-users is called without a scope", async () => {
  const f = fixture({});
  expect(await f.run("jira.assignable-users", { query: "ann" })).toEqual({
    data: {
      outcome: "failed",
      reason: "invalid-input",
      messages: [
        "Pass exactly one of projectKey or issueKey, optionally with query. Do not pass both.",
      ],
    },
    isError: true,
  });
});

it("keeps every pre-dispatch rule inside the 200-byte message bound", () => {
  for (const [tool, rule] of [
    ...Object.entries(JIRA_READ_INPUT_RULES),
    ["generic", JIRA_READ_GENERIC_INPUT_RULE],
  ]) {
    expect(Buffer.byteLength(JSON.stringify(rule)), tool).toBeLessThanOrEqual(
      JIRA_MUTATION_DETAIL_LIMITS.messageBytes,
    );
  }
});

it.each([
  [401, "auth-failed"],
  [403, "permission-denied"],
  [404, "not-found"],
  [400, "field-validation"],
  [409, "conflict"],
] as const)(
  "returns closed failure for HTTP %s without exposing remote details",
  async (status, reason) => {
    const f = fixture({});
    f.http.mockResolvedValue(response({ privateDetail: "omit-me" }, status));
    expect(await f.run("jira.projects")).toEqual({
      data: { outcome: "failed", reason },
      isError: true,
    });
    expect(f.http).toHaveBeenCalledTimes(1);
  },
);

it("hands the model Jira's own explanation of a refused search, bounded", async () => {
  const f = fixture({});
  f.http.mockResolvedValue(
    response(
      {
        errorMessages: [
          "Error in the JQL Query: The character '[' is a reserved JQL character.",
          "x".repeat(400),
        ],
        errors: { jql: "The JQL query is not valid." },
        privateDetail: "omit-me",
      },
      400,
    ),
  );
  const result = await f.run("jira.search", { jql: 'summary ~ "[LH-002]"' });
  expect(result).toEqual({
    data: {
      outcome: "failed",
      reason: "field-validation",
      fieldErrors: [{ fieldId: "jql", message: "The JQL query is not valid." }],
      messages: [
        "Error in the JQL Query: The character '[' is a reserved JQL character.",
        expect.stringMatching(/^x+/u),
      ],
    },
    isError: true,
  });
  expect(JSON.stringify(result)).not.toContain("omit-me");
  expect(JSON.stringify(result).length).toBeLessThan(800);
});

it.each(["timeout", "network-error"] as const)(
  "classifies %s without pretending to observe a project",
  async (kind) => {
    const f = fixture([]);
    f.http.mockResolvedValue({ kind });
    expect(await f.run("jira.projects")).toMatchObject({
      isError: true,
      data: { outcome: "failed", reason: kind === "timeout" ? "timeout" : "unavailable" },
    });
  },
);

it.each([
  ["jira.projects", {}, {}],
  ["jira.projects", {}, [PROJECTS[0], PROJECTS[0]]],
  ["jira.projects", {}, [{ id: "1", key: "SYN" }]],
  ["jira.issue", { issueKey: "SYN-1" }, {}],
  [
    "jira.issue",
    { issueKey: "SYN-1" },
    { ...ISSUE, fields: { ...ISSUE.fields, description: { type: "doc" } } },
  ],
  ["jira.issue", { issueKey: "SYN-1" }, { ...ISSUE, fields: { ...ISSUE.fields, labels: [1] } }],
  [
    "jira.search",
    { jql: "project=SYN" },
    { startAt: 1, maxResults: 25, total: 1, issues: [ISSUE] },
  ],
  [
    "jira.search",
    { jql: "project=SYN" },
    { startAt: 0, maxResults: 25, total: "1", issues: [ISSUE] },
  ],
  [
    "jira.comments",
    { issueKey: "SYN-1" },
    { startAt: 0, maxResults: 25, total: 2, comments: [COMMENT, COMMENT] },
  ],
  [
    "jira.comments",
    { issueKey: "SYN-1" },
    { startAt: 0, maxResults: 25, total: 1, comments: [{ ...COMMENT, created: 1 }] },
  ],
  ["jira.transitions", { issueKey: "SYN-1" }, { transitions: [{ id: "1" }] }],
  [
    "jira.transitions",
    { issueKey: "SYN-1" },
    { transitions: [{ id: "1", name: "Open", fields: [] }] },
  ],
  ["jira.edit-fields", { issueKey: "SYN-1" }, { fields: [] }],
  ["jira.create-fields", { projectKey: "SYN", issueTypeId: "1" }, { ...REMOTE_PAGE, values: [{}] }],
  [
    "jira.issue-types",
    { projectKey: "SYN" },
    { ...REMOTE_PAGE, values: [{ id: "x", name: "Task", subtask: false }] },
  ],
  ["jira.assignable-users", { projectKey: "SYN" }, [{ name: "reader", active: true }]],
] satisfies readonly (readonly [JiraManagedReadToolName, CatalogJsonObject, unknown])[])(
  "fails closed on malformed %s payload %j",
  async (name, args, body) => {
    expect(await fixture(body).run(name, args)).toMatchObject({
      isError: true,
      data: { outcome: "failed", reason: "malformed-payload" },
    });
  },
);

it("sorts and slices a fully validated local project collection", async () => {
  const f = fixture(PROJECTS);
  expect((await f.run("jira.projects", { maxResults: 1 })).data).toEqual({
    outcome: "succeeded",
    items: [{ id: "1", key: "AAA", name: "First" }],
    startAt: 0,
    total: 2,
    nextStartAt: 1,
  });
  expect((await f.run("jira.projects", { startAt: 1, maxResults: 1 })).data).toEqual({
    outcome: "succeeded",
    items: [{ id: "2", key: "ZZZ", name: "Last" }],
    startAt: 1,
    total: 2,
  });
});
it("returns search continuation only at the validated remote page boundary", async () => {
  const f = fixture({ startAt: 2, maxResults: 1, total: 4, issues: [ISSUE] });
  const result = await f.run("jira.search", { jql: "project=SYN", startAt: 2, maxResults: 1 });
  expect(result.data).toMatchObject({ startAt: 2, total: 4, nextStartAt: 3 });
  expect(result.data.items).toMatchObject([
    {
      key: "SYN-1",
      browseUrl: "https://jira.example.invalid/context/browse/SYN-1",
      assigneeEmpty: true,
    },
  ]);
  expect(JSON.stringify(result)).not.toContain("description");
});
it("keeps legacy metadata paging distinct from issue paging", async () => {
  const f = fixture({ start: 1, size: 1, last: false, total: 3, values: [META] });
  expect(
    (
      await f.run("jira.create-fields", {
        projectKey: "SYN",
        issueTypeId: "1",
        startAt: 1,
        maxResults: 1,
      })
    ).data,
  ).toMatchObject({ startAt: 1, nextStartAt: 2, items: [{ id: "summary", required: true }] });
});
it("points create fields at jira.draft for several issues, and only create fields", async () => {
  // S05 of epic #4173: a model read create fields, then created three epics one by one and the
  // human approved three times where one draft asks once. Later runs left the labels out of the
  // draft and added them by three edits, or wrote the description as a JSON object.
  const created = await fixture({ ...REMOTE_PAGE, values: [META] }).run("jira.create-fields", {
    projectKey: "SYN",
    issueTypeId: "1",
  });
  expect(created.data.draft).toEqual({
    tool: "jira.draft",
    use: "Put several new issues in one jira.draft, each with every field it needs, labels included: the human approves it once, while each jira.create or jira.edit asks again. Use the description field's inputSchema; native text uses h2. Title for section headings.",
  });
  const types = await fixture({
    ...REMOTE_PAGE,
    values: [{ id: "1", name: "Task", subtask: false }],
  }).run("jira.issue-types", { projectKey: "SYN" });
  expect(types.data).not.toHaveProperty("draft");
  const refused = await fixture({ ...REMOTE_PAGE, values: [{}] }).run("jira.create-fields", {
    projectKey: "SYN",
    issueTypeId: "1",
  });
  expect(refused.data).toMatchObject({ outcome: "failed" });
  expect(refused.data).not.toHaveProperty("draft");
});
it("shows the reporter Jira assigns on create as defaulted, so the model does not invent one", async () => {
  // Customer test 2026-11-10: Jira's create metadata marked the reporter required without a
  // default; the model set reporter "admin" on five epics and Jira refused each as unknown user.
  const values = [field("summary", "string", true), field("reporter", "user", true)];
  const created = await fixture({ ...REMOTE_PAGE, total: values.length, values }).run(
    "jira.create-fields",
    { projectKey: "SYN", issueTypeId: "1" },
  );
  expect(created.data.items).toEqual([
    expect.objectContaining({ id: "summary", required: true, hasDefaultValue: false }),
    expect.objectContaining({ id: "reporter", required: true, hasDefaultValue: true }),
  ]);
});
it("advertises explicit Markdown provenance only for Data Center description input", async () => {
  const values = [field("description", "string"), field("environment", "string")];
  const created = await fixture({ ...REMOTE_PAGE, total: values.length, values }).run(
    "jira.create-fields",
    {
      projectKey: "SYN",
      issueTypeId: "1",
    },
  );
  expect(created.data).toMatchObject({ outcome: "succeeded" });
  const inputSchema: unknown = expect.anything();
  expect(created.data.items).toEqual([
    expect.objectContaining({
      id: "description",
      nativeFormat: "jira-wiki",
      markdownSerialization: "supported-markdown",
      inputSchema: {
        description: JIRA_DESCRIPTION_INPUT_SCHEMA.description,
        oneOf: [
          { type: "string", maxLength: 32768 },
          {
            type: "object",
            additionalProperties: false,
            required: ["format", "text"],
            properties: {
              format: { type: "string", enum: ["markdown"] },
              text: { type: "string", maxLength: 32768 },
            },
          },
        ],
      },
    }),
    expect.not.objectContaining({ inputSchema }),
  ]);
  const cloud = await fixture({ ...REMOTE_PAGE, values }, "cloud").run("jira.create-fields", {
    projectKey: "SYN",
    issueTypeId: "1",
  });
  expect(cloud.data).toMatchObject({ outcome: "failed", reason: "unsupported-deployment" });
});

it("offers the same isolated Markdown input contract when editing a description", async () => {
  const f = fixture({
    fields: {
      description: field("description", "string"),
      environment: field("environment", "string"),
    },
  });
  const first = await f.run("jira.edit-fields", { issueKey: "SYN-1" });
  const firstItems = first.data.items;
  if (!Array.isArray(firstItems)) throw new TypeError("Missing first edit metadata items");
  expect(firstItems).toHaveLength(2);
  expect(firstItems[0]).toMatchObject({
    id: "description",
    nativeFormat: "jira-wiki",
    markdownSerialization: "supported-markdown",
  });
  expect(firstItems[1]).not.toHaveProperty("inputSchema");
  const originalSchema = structuredClone(descriptionSchemaOf(first));
  expect(originalSchema).toHaveProperty("oneOf.0", { type: "string", maxLength: 32768 });
  Reflect.set(descriptionSchemaOf(first), "oneOf", []);
  const second = await f.run("jira.edit-fields", { issueKey: "SYN-1" });
  const secondItems = second.data.items;
  if (!Array.isArray(secondItems)) throw new TypeError("Missing second edit metadata items");
  expect(secondItems).toHaveLength(2);
  expect(secondItems[0]).toMatchObject({ id: "description" });
  expect(secondItems[1]).not.toHaveProperty("inputSchema");
  expect(descriptionSchemaOf(second)).toEqual(originalSchema);
});

it("retains transition metadata availability and safely omits malformed targets", async () => {
  const f = fixture({
    transitions: [
      { id: "1", name: "First" },
      { id: "2", name: "Second", fields: null, to: {} },
    ],
  });
  expect(
    (await f.run("jira.transitions", { issueKey: "SYN-1", startAt: 1, maxResults: 1 })).data,
  ).toMatchObject({
    items: [{ id: "2", metadataAvailable: false }],
    startAt: 1,
    total: 2,
    browseUrl: "https://jira.example.invalid/context/browse/SYN-1",
  });
});
it("uses issue-scoped assignment lookup and resumes until an actual empty page", async () => {
  const f = fixture([{ name: "reader", displayName: "Reader", active: false }]);
  expect(
    (await f.run("jira.assignable-users", { issueKey: "SYN-1", startAt: 2, maxResults: 1 })).data,
  ).toMatchObject({ startAt: 2, nextStartAt: 3 });
  expect(new URL(f.http.mock.calls[0]?.[0].url ?? "").searchParams.get("issueKey")).toBe("SYN-1");
  f.http.mockResolvedValue(response([]));
  expect((await f.run("jira.assignable-users", { projectKey: "SYN", startAt: 3 })).data).toEqual({
    outcome: "succeeded",
    items: [],
    startAt: 3,
  });
});
it("projects selected custom fields from their observed schema without publishing extra fields", async () => {
  const f = fixture({
    ...ISSUE,
    fields: { ...ISSUE.fields, customfield_1: "Selected", customfield_2: "omit-me" },
    names: { customfield_1: "Synthetic" },
    schema: {
      customfield_1: {
        type: "string",
        custom: "com.atlassian.jira.plugin.system.customfieldtypes:textfield",
      },
    },
  });
  const result = await f.run("jira.issue", { issueKey: "SYN-1", fields: ["customfield_1"] });
  expect(result.data.items).toMatchObject([
    { fieldValues: [{ id: "customfield_1", state: "value", text: "Selected" }] },
  ]);
  const url = new URL(f.http.mock.calls[0]?.[0].url ?? "");
  expect(url.searchParams.get("fields")).toContain("customfield_1");
  expect(url.searchParams.get("expand")).toBe("names,schema");
  expect(JSON.stringify(result)).not.toContain("omit-me");
});
describe("jira.search with requested fields (#4176)", () => {
  const SCHEMAS = {
    customfield_1: {
      type: "string",
      custom: "com.atlassian.jira.plugin.system.customfieldtypes:textfield",
    },
    customfield_2: { type: "array", items: "string", custom: "vendor.plugin:tags" },
    parent: { type: "issuelink", system: "parent" },
  };
  const search = (issues: readonly unknown[], maxResults = 25): unknown => ({
    startAt: 0,
    maxResults,
    total: issues.length,
    issues,
    names: { customfield_1: "Synthetic", customfield_2: "Tags", parent: "Parent" },
    schema: SCHEMAS,
  });
  const hit = (key: string, extra: Record<string, unknown>): unknown => ({
    ...ISSUE,
    id: key.replace("SYN-", "100"),
    key,
    fields: { ...ISSUE.fields, ...extra },
  });
  it("asks Jira for the standard summary fields plus the requested ones and the instance's own names and types", async () => {
    const f = fixture(search([hit("SYN-1", { customfield_1: "Selected", customfield_2: ["a"] })]));
    const result = await f.run("jira.search", {
      jql: "project=SYN",
      fields: ["customfield_1", "parent", "customfield_2"],
    });
    const url = new URL(f.http.mock.calls[0]?.[0].url ?? "");
    expect(url.searchParams.get("fields")).toContain("summary");
    expect(url.searchParams.get("fields")).toContain("customfield_2");
    expect(url.searchParams.get("expand")).toBe("names,schema");
    expect(result.data.items).toMatchObject([
      {
        key: "SYN-1",
        fieldValues: [
          { id: "customfield_1", state: "value", text: "Selected" },
          { id: "parent", kind: "issue", state: "unavailable" },
          { id: "customfield_2", kind: "opaque", state: "value", text: '["a"]' },
        ],
      },
    ]);
  });
  it("reads each result's own value and distinguishes empty, absent and unknown fields", async () => {
    const f = fixture(
      search([
        hit("SYN-1", { parent: { key: "SYN-9", id: "10009" }, customfield_1: null }),
        hit("SYN-2", {}),
      ]),
    );
    const result = await f.run("jira.search", {
      jql: "project=SYN",
      fields: ["parent", "customfield_1", "customfield_404"],
    });
    expect(result.data.items).toMatchObject([
      {
        key: "SYN-1",
        fieldValues: [
          { id: "parent", state: "value", text: "SYN-9" },
          { id: "customfield_1", state: "empty" },
          { id: "customfield_404", kind: "unsupported", state: "unavailable" },
        ],
      },
      {
        key: "SYN-2",
        fieldValues: [
          { id: "parent", state: "unavailable" },
          { id: "customfield_1", state: "unavailable" },
          { id: "customfield_404", kind: "unsupported", state: "unavailable" },
        ],
      },
    ]);
  });
  it("does not repeat a requested field the result row already carries, and keeps one it does not", async () => {
    const f = fixture(
      search([hit("SYN-1", { customfield_1: "Selected", priority: { id: "3", name: "High" } })]),
    );
    const result = await f.run("jira.search", {
      jql: "project=SYN",
      fields: ["status", "labels", "assignee", "created", "customfield_1", "reporter"],
    });
    const [row] = result.data.items as readonly Record<string, unknown>[];
    expect(row).toMatchObject({
      status: { name: "Open" },
      labels: ["synthetic"],
      assigneeEmpty: true,
      created: "2026-10-28",
    });
    expect(row?.fieldValues).toMatchObject([
      { id: "customfield_1", state: "value", text: "Selected" },
      { id: "reporter" },
    ]);
    expect(row?.fieldValues as readonly unknown[]).toHaveLength(2);
  });
  it("omits fieldValues when every requested field is already on the row, but keeps an absent one visible", async () => {
    const f = fixture(search([hit("SYN-1", {})]));
    const carried = await f.run("jira.search", {
      jql: "project=SYN",
      fields: ["status", "labels"],
    });
    expect(JSON.stringify(carried.data.items)).not.toContain("fieldValues");
    const absent = await f.run("jira.search", { jql: "project=SYN", fields: ["priority"] });
    expect(absent.data.items).toMatchObject([
      { fieldValues: [{ id: "priority", state: "unavailable" }] },
    ]);
  });
  describe("steering a search that asks for bodies across more issues than one page", () => {
    const many = (total: number, issues: readonly unknown[]): unknown => ({
      ...(search(issues) as Record<string, unknown>),
      total,
    });
    it("carries one closed guidance sentence built from counts only", async () => {
      const f = fixture(
        many(240, [hit("SYN-1", { customfield_1: "Private body text", description: "Secret" })]),
      );
      const result = await f.run("jira.search", {
        jql: 'project = "Private Project Name"',
        fields: ["description", "customfield_1"],
      });
      const guidance = result.data.guidance;
      expect(typeof guidance).toBe("string");
      expect(guidance).toContain("240");
      expect(guidance).toContain("jira.report");
      expect(guidance).toContain("jira.issue");
      expect(guidance).not.toMatch(/Private|Secret|SYN-1/u);
    });
    it("never claims more than the row returned: a value cut for size is marked unavailable and the sentence says so", async () => {
      const f = fixture(many(240, [hit("SYN-1", { customfield_1: "x".repeat(20000) })]));
      const result = await f.run("jira.search", {
        jql: "project=SYN",
        fields: ["customfield_1", "customfield_2"],
      });
      const [row] = result.data.items as readonly Record<string, unknown>[];
      expect(row?.fieldValues).toMatchObject([
        { id: "customfield_1", state: "unavailable" },
        { id: "customfield_2", state: "unavailable" },
      ]);
      const guidance = result.data.guidance as string;
      expect(guidance).toMatch(/marked unavailable/u);
      expect(guidance).toMatch(/cut/u);
      expect(guidance).not.toMatch(/returned the requested field values/u);
    });
    it.each([
      [
        "every issue fits one page",
        many(1, [hit("SYN-1", { customfield_1: "x" })]),
        ["customfield_1"],
      ],
      ["no field is requested", many(240, [hit("SYN-1", {})]), undefined],
      ["only row fields are requested", many(240, [hit("SYN-1", {})]), ["status", "labels"]],
    ])("adds no guidance when %s", async (_name, body, fields) => {
      const f = fixture(body);
      const result = await f.run("jira.search", {
        jql: "project=SYN",
        ...(fields === undefined ? {} : { fields }),
      });
      expect(result.data).not.toHaveProperty("guidance");
    });
  });
  it("keeps the summary-only shape when no fields are requested", async () => {
    const f = fixture(search([hit("SYN-1", {})]));
    const result = await f.run("jira.search", { jql: "project=SYN" });
    const url = new URL(f.http.mock.calls[0]?.[0].url ?? "");
    expect(url.searchParams.get("expand")).toBeNull();
    expect(JSON.stringify(result.data.items)).not.toContain("fieldValues");
  });
  it.each([
    [[]],
    [Array.from({ length: 21 }, (_, index) => `customfield_${String(index + 1)}`)],
    [["customfield_1", "customfield_1"]],
    [["not a field id"]],
    [["__proto__"]],
    ["customfield_1"],
  ])("refuses an invalid field selection without contacting Jira %#", async (fields) => {
    const f = fixture(search([]));
    const result = await f.run("jira.search", {
      jql: "project=SYN",
      fields: fields as unknown as CatalogJsonObject[string],
    });
    expect(result.isError).toBe(true);
    expect(f.http).not.toHaveBeenCalled();
  });
  it("bounds a page of field-heavy results and resumes at the first unreturned issue", async () => {
    const big = "x".repeat(3000);
    const issues = Array.from({ length: 100 }, (_, index) =>
      hit(`SYN-${String(index + 1)}`, { customfield_2: [big] }),
    );
    const f = fixture(search(issues, 100));
    const result = await f.run("jira.search", {
      jql: "project=SYN",
      fields: ["customfield_2"],
      maxResults: 100,
    });
    const count = Array.isArray(result.data.items) ? result.data.items.length : 0;
    expect(count).toBeGreaterThan(0);
    expect(count).toBeLessThan(100);
    expect(result.data.nextStartAt).toBe(count);
    expect(Buffer.byteLength(JSON.stringify(result.data))).toBeLessThan(262144);
  });
});
it("bounds a near-cap comment page with a continuation at the first unpublished comment", async () => {
  const comments = Array.from({ length: 30 }, (_, index) => ({
    ...COMMENT,
    id: String(index),
    body: "x".repeat(8600),
  }));
  const f = fixture({ startAt: 0, maxResults: 30, total: 30, comments });
  const result = await f.run("jira.comments", { issueKey: "SYN-1", maxResults: 30 });
  expect(result.data.outcome).toBe("succeeded");
  expect(Array.isArray(result.data.items)).toBe(true);
  const count = Array.isArray(result.data.items) ? result.data.items.length : 0;
  expect(count).toBeGreaterThan(0);
  expect(count).toBeLessThan(comments.length);
  expect(result.data.nextStartAt).toBe(count);
  expect(Buffer.byteLength(JSON.stringify(result.data))).toBeLessThan(262144);
  expect(result.data.items).toEqual(comments.slice(0, count));
});
it("rejects an oversized project collection before silently slicing it", async () => {
  const f = fixture(
    Array.from({ length: 5001 }, (_, index) => ({
      id: String(index),
      key: `S${String(index)}`,
      name: "Synthetic",
    })),
  );
  expect(await f.run("jira.projects")).toEqual({
    isError: true,
    data: { outcome: "failed", reason: "bounds-exceeded" },
  });
});
it("refuses a description whose Unicode bytes exceed the catalog string limit", async () => {
  const f = fixture({ ...ISSUE, fields: { ...ISSUE.fields, description: "漢".repeat(30000) } });
  expect(await f.run("jira.issue", { issueKey: "SYN-1" })).toEqual({
    isError: true,
    data: { outcome: "failed", reason: "bounds-exceeded" },
  });
});

// A description or comment over the old 32768-character cap is a bounds question the catalog byte
// limit already answers; it was reported as a malformed payload and the whole read was lost (#4235).
it("reads a description longer than 32768 characters that still fits the catalog limit", async () => {
  const description = "x".repeat(40_000);
  const f = fixture({ ...ISSUE, fields: { ...ISSUE.fields, description } });
  const result = await f.run("jira.issue", { issueKey: "SYN-1" });
  expect(result.isError).toBeUndefined();
  expect(result.data.items).toEqual([expect.objectContaining({ key: "SYN-1", description })]);
});
it("names a description beyond the catalog byte limit a bounds failure, not a malformed payload", async () => {
  const f = fixture({ ...ISSUE, fields: { ...ISSUE.fields, description: "x".repeat(70_000) } });
  expect(await f.run("jira.issue", { issueKey: "SYN-1" })).toEqual({
    isError: true,
    data: { outcome: "failed", reason: "bounds-exceeded" },
  });
});
it("names a comment beyond the catalog byte limit a bounds failure, not a malformed payload", async () => {
  const comments = [COMMENT, { ...COMMENT, id: "11", body: "x".repeat(70_000) }];
  const f = fixture({ startAt: 0, maxResults: 2, total: 2, comments });
  const result = await f.run("jira.comments", { issueKey: "SYN-1", maxResults: 2 });
  expect(result.isError).toBe(true);
  expect(result.data).toMatchObject({ outcome: "failed", reason: "bounds-exceeded" });
});

it.each([
  ["jira.components", { projectIdOrKey: "SYN" }, "component", "20000"],
  ["jira.component", { componentId: "20000" }, "component", "20000"],
  ["jira.versions", { projectIdOrKey: "SYN" }, "version", "30000"],
  ["jira.version", { versionId: "30000" }, "version", "30000"],
] as const)(
  "routes advertised %s through the fixed REST v2 metadata read",
  async (name, args, entity, id) => {
    const f = fixture(undefined);
    f.http.mockImplementation((request) => {
      const path = new URL(request.url).pathname;
      const item = { id, project: "SYN", projectId: 10000, name: "Metadata" };
      const body = path.endsWith(`/${entity}s`)
        ? [item]
        : path.includes("/project/")
          ? { id: "10000", key: "SYN" }
          : item;
      return Promise.resolve(response(body));
    });
    const tool = f.provider.tools().find((entry) => entry.name === name);
    expect(tool).toBeDefined();
    const result = await tool?.execute(args, {
      invocationId: "metadata-read",
      correlationId: "metadata-read",
      signal: f.controller.signal,
      beforeEffect: f.beforeEffect,
    });
    expect(result?.data.outcome).toBe("succeeded");
    expect(f.http).toHaveBeenCalled();
    for (const [request] of f.http.mock.calls) {
      expect(request.method).toBe("GET");
      expect(new URL(request.url).pathname.startsWith("/context/rest/api/2/")).toBe(true);
    }
  },
);
