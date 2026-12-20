import { describe, expect, it, vi } from "vitest";
import {
  permissiveJiraTemplates,
  SYNTHETIC_ISSUE_TYPES,
} from "../../../tests/support/jira-test-templates.js";
import {
  matchesDraftQuery,
  storedDraftFields,
} from "../../../tests/support/jira-synthetic-draft-remote.js";
import type { AtlassianHttpBodyPort } from "./atlassian-http-port.js";
import {
  JIRA_DRAFT_IDENTITY_PREFIX,
  JIRA_DRAFT_SEARCH_PAGES_MAX,
  JIRA_DRAFT_SEARCH_PAGE_SIZE,
  checkJiraDraft,
  excludedJiraDraftRefs,
  jiraDraftIdentity,
  parseJiraDraft,
  resolveJiraDraftItem,
  type JiraDraft,
} from "./jira-draft.js";
import type { JiraTraceRequest } from "./jira-requirement-trace.js";
import { executeJiraDraftItem, findJiraDraftItem } from "./jira-managed-mutations.js";
import { field, LINKS_FIELD, response } from "../../../tests/support/jira-managed-remote.js";

const LABELS = {
  ...field("labels", "array"),
  operations: ["set", "add", "remove"],
  schema: { type: "array", items: "string", system: "labels" },
};
const PARENT = { ...field("parent", "issuelink"), schema: { type: "issuelink", system: "parent" } };
const BASE_FIELDS = [
  field("project", "project", true),
  field("issuetype", "issuetype", true),
  field("summary", "string", true),
  PARENT,
  {
    ...field("customfield_10001", "any"),
    schema: { type: "any", custom: "com.pyxis.greenhopper.jira:gh-epic-link" },
  },
  LINKS_FIELD,
];

function item(ref: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ref,
    projectId: "10000",
    issueTypeId: "10001",
    fields: { summary: `Item ${ref}` },
    ...extra,
  };
}
function draft(items: readonly Record<string, unknown>[]): JiraDraft {
  const parsed = parseJiraDraft({ items });
  if (parsed === undefined) throw new Error("expected a valid draft");
  return parsed;
}

describe("parseJiraDraft", () => {
  it("orders items so every referenced item comes first, keeping the given order otherwise", () => {
    const parsed = draft([
      item("task", { parent: { fieldId: "customfield_10100", ref: "epic" } }),
      item("epic"),
      item("bug", { links: [{ type: "Relates", direction: "outward", ref: "task" }] }),
      item("loose"),
    ]);
    expect(parsed.items.map((entry) => entry.ref)).toEqual(["epic", "task", "bug", "loose"]);
  });

  it("drops routing fields that only restate the item's own ids, in any letter case (S17 of #4173)", () => {
    // Qwen wrote `project` and `issueType` beside projectId and issueTypeId into all 25 items, and
    // Jira refused every one after the draft was approved.
    const parsed = draft([
      {
        ...item("a"),
        fields: {
          summary: "Item a",
          project: { id: "10000" },
          issueType: { id: "10001" },
          labels: ["anforderung"],
        },
      },
    ]);
    expect(parsed.items[0]?.fields).toEqual({ summary: "Item a", labels: ["anforderung"] });
  });

  it.each([
    ["an unknown reference", [item("a", { parent: { fieldId: "parent", ref: "missing" } })]],
    ["a self-reference", [item("a", { parent: { fieldId: "parent", ref: "a" } })]],
    [
      "a cycle",
      [
        item("a", { links: [{ type: "Blocks", direction: "outward", ref: "b" }] }),
        item("b", { links: [{ type: "Blocks", direction: "outward", ref: "a" }] }),
      ],
    ],
    ["a duplicate reference", [item("a"), item("a")]],
    ["a missing summary", [{ ...item("a"), fields: { description: "x" } }]],
    ["a routing override", [{ ...item("a"), fields: { summary: "x", project: { id: "1" } } }]],
    [
      "a routing override in another letter case",
      [{ ...item("a"), fields: { summary: "x", issueType: { id: "999" } } }],
    ],
    [
      "a parent field also written directly",
      [
        {
          ...item("a", { parent: { fieldId: "parent", issueKey: "SYN-9" } }),
          fields: { summary: "x", parent: "SYN-1" },
        },
      ],
    ],
    [
      "both ref and issueKey",
      [item("a", { parent: { fieldId: "parent", ref: "a", issueKey: "SYN-1" } })],
    ],
    ["an unknown item key", [{ ...item("a"), extra: true }]],
    ["an invalid ref", [item("1abc")]],
    ["a non-numeric project", [{ ...item("a"), projectId: "SYN" }]],
    [
      "an invalid link direction",
      [item("a", { links: [{ type: "Relates", direction: "up", issueKey: "SYN-1" }] })],
    ],
    ["no items", []],
  ])("refuses %s", (_name, items) => {
    expect(parseJiraDraft({ items })).toBeUndefined();
  });

  // The refusal names why, and which item, so the model can correct the draft in the same turn.
  it.each([
    ["no items", { items: [] }, "items-missing", undefined],
    ["a top-level key", { items: [item("a")], extra: 1 }, "draft-shape", undefined],
    ["an unknown item key", { items: [item("a"), { ...item("b"), x: 1 }] }, "item-shape", 2],
    ["an invalid ref", { items: [item("1abc")] }, "item-ref", 1],
    ["a non-numeric project", { items: [{ ...item("a"), projectId: "SYN" }] }, "item-ids", 1],
    [
      "a missing summary",
      { items: [item("a"), item("b"), { ...item("c"), fields: { description: "x" } }] },
      "item-fields",
      3,
    ],
    [
      "a parent field also written directly",
      {
        items: [
          {
            ...item("a", { parent: { fieldId: "parent", issueKey: "SYN-9" } }),
            fields: { summary: "x", parent: "SYN-1" },
          },
        ],
      },
      "item-fields",
      1,
    ],
    [
      "a parent without a target",
      { items: [item("a", { parent: { fieldId: "parent" } })] },
      "item-parent",
      1,
    ],
    [
      "a link without a target",
      { items: [item("a", { links: [{ type: "Relates", direction: "outward" }] })] },
      "item-links",
      1,
    ],
    [
      "empty requirement ids",
      { items: [item("a", { requirementIds: [] })] },
      "item-requirements",
      1,
    ],
    ["a duplicate reference", { items: [item("a"), item("a")] }, "ref-duplicate", undefined],
    [
      "a self-reference",
      { items: [item("a"), item("b", { parent: { fieldId: "parent", ref: "b" } })] },
      "ref-self",
      2,
    ],
    [
      "an unknown reference",
      { items: [item("a", { parent: { fieldId: "parent", ref: "missing" } })] },
      "ref-unknown",
      1,
    ],
    [
      "a cycle",
      {
        items: [
          item("a", { parent: { fieldId: "parent", ref: "b" } }),
          item("b", { parent: { fieldId: "parent", ref: "a" } }),
        ],
      },
      "ref-cycle",
      undefined,
    ],
  ])("names the problem of %s", (_name, args, problem, position) => {
    expect(checkJiraDraft(args)).toEqual({
      ok: false,
      problem,
      ...(position === undefined ? {} : { item: position }),
    });
  });

  it("accepts a chain of any depth: an epic, its task and the task's sub-tasks", () => {
    const checked = checkJiraDraft({
      items: [
        item("sub2", { parent: { fieldId: "parent", ref: "task" } }),
        item("sub1", { parent: { fieldId: "parent", ref: "task" } }),
        item("task", { parent: { fieldId: "customfield_10100", ref: "epic" } }),
        item("epic"),
      ],
    });
    expect(checked.ok && checked.draft.items.map((entry) => entry.ref)).toEqual([
      "epic",
      "task",
      "sub2",
      "sub1",
    ]);
  });

  it("has no item-count limit, and refuses unknown top-level keys", () => {
    const many = Array.from({ length: 1500 }, (_, index) => item(`i${String(index)}`));
    expect(parseJiraDraft({ items: many })?.items).toHaveLength(1500);
    expect(parseJiraDraft({ items: [item("a")], extra: 1 })).toBeUndefined();
  });
});

describe("excludedJiraDraftRefs", () => {
  it("extends the deselection to every dependent item and ignores unknown references", () => {
    const parsed = draft([
      item("epic"),
      item("task", { parent: { fieldId: "customfield_10100", ref: "epic" } }),
      item("sub", { parent: { fieldId: "parent", ref: "task" } }),
      item("bug", { links: [{ type: "Relates", direction: "outward", ref: "sub" }] }),
      item("other"),
    ]);
    expect([...excludedJiraDraftRefs(parsed, ["task", "ghost"])].sort()).toEqual([
      "bug",
      "sub",
      "task",
    ]);
    expect(excludedJiraDraftRefs(parsed, [])).toEqual(new Set());
  });
});

describe("jiraDraftIdentity", () => {
  it("depends on project, issue type and normalized summary, not on the reference", () => {
    const [a] = draft([item("a")]).items;
    const [b] = draft([{ ...item("b"), fields: { summary: "  Item   a " } }]).items;
    const [c] = draft([{ ...item("a"), issueTypeId: "10002" }]).items;
    if (a === undefined || b === undefined || c === undefined) throw new Error("items");
    expect(jiraDraftIdentity(a)).toBe(jiraDraftIdentity(b));
    expect(jiraDraftIdentity(a)).not.toBe(jiraDraftIdentity(c));
    expect(jiraDraftIdentity(a)).toMatch(
      new RegExp(`^${JIRA_DRAFT_IDENTITY_PREFIX}[a-f0-9]{20}$`, "u"),
    );
  });
});

describe("resolveJiraDraftItem", () => {
  it("writes the parent key into the named field and resolves link references", () => {
    const parsed = draft([
      item("epic"),
      item("task", {
        parent: { fieldId: "customfield_10100", ref: "epic" },
        links: [
          { type: "Relates", direction: "inward", ref: "epic" },
          { type: "Blocks", direction: "outward", issueKey: "SYN-7" },
        ],
      }),
    ]);
    const task = parsed.items[1];
    if (task === undefined) throw new Error("task");
    expect(resolveJiraDraftItem(task, new Map())).toBeUndefined();
    expect(resolveJiraDraftItem(task, new Map([["epic", "SYN-3"]]))).toEqual({
      projectId: "10000",
      issueTypeId: "10001",
      fields: { summary: "Item task", customfield_10100: "SYN-3" },
      links: [
        { type: "Relates", direction: "inward", issueKey: "SYN-3" },
        { type: "Blocks", direction: "outward", issueKey: "SYN-7" },
      ],
    });
  });
});

interface StoredIssue {
  readonly key: string;
  readonly id: string;
  fields: Record<string, unknown>;
}
/**
 * The answers that do not depend on the test: the identity a creation is judged by (a template
 * governs a project and an issue type, #4354) and the create metadata.
 */
function fixedAnswer(
  url: URL,
  createFields: readonly Record<string, unknown>[],
): ReturnType<typeof response> | undefined {
  if (url.pathname.endsWith("/project/10000")) return response({ id: "10000", key: "SYN" });
  const type = /\/issuetype\/(\d{1,10})$/u.exec(url.pathname);
  if (type !== null) return response({ id: type[1], name: "Task" });
  return url.pathname.includes("createmeta")
    ? response({
        values: createFields,
        start: 0,
        size: 100,
        last: true,
        total: createFields.length,
      })
    : undefined;
}
function syntheticJira(options: {
  readonly labels: boolean;
  readonly description?: boolean;
  readonly existing?: StoredIssue[];
}): {
  readonly http: ReturnType<typeof vi.fn<AtlassianHttpBodyPort>>;
  readonly issues: StoredIssue[];
  readonly queries: string[];
} {
  const issues: StoredIssue[] = [...(options.existing ?? [])];
  const queries: string[] = [];
  const base =
    options.description === true ? [...BASE_FIELDS, field("description", "string")] : BASE_FIELDS;
  const createFields = options.labels ? [...base, LABELS] : base;
  const read = (url: URL): ReturnType<AtlassianHttpBodyPort> => {
    const fixed = fixedAnswer(url, createFields);
    if (fixed !== undefined) return Promise.resolve(fixed);
    if (url.pathname.endsWith("/search")) {
      const jql = url.searchParams.get("jql") ?? "";
      queries.push(jql);
      const found = issues.filter((issue) => matchesDraftQuery(issue, jql));
      // Jira pages its results and states the size of the whole candidate set.
      const startAt = Number(url.searchParams.get("startAt") ?? "0");
      const maxResults = Number(url.searchParams.get("maxResults") ?? "50");
      return Promise.resolve(
        response({
          startAt,
          maxResults,
          total: found.length,
          issues: found
            .slice(startAt, startAt + maxResults)
            .map(({ key, id, fields }) => ({ key, id, fields })),
        }),
      );
    }
    const issue = issues.find((entry) => url.pathname.endsWith(`/issue/${entry.key}`));
    return Promise.resolve(
      issue === undefined
        ? response({}, 404)
        : response({ key: issue.key, id: issue.id, fields: issue.fields }),
    );
  };
  const http = vi.fn<AtlassianHttpBodyPort>((request) => {
    const url = new URL(request.url);
    if (request.method === "GET") return read(url);
    const body = JSON.parse(request.bodyJson ?? "{}") as { fields: Record<string, unknown> };
    const created: StoredIssue = {
      key: `SYN-${String(issues.length + 1)}`,
      id: String(10001 + issues.length),
      fields: storedDraftFields(body),
    };
    issues.push(created);
    return Promise.resolve(response({ key: created.key, id: created.id }, 201));
  });
  return { http, issues, queries };
}
function runItem(
  jira: ReturnType<typeof syntheticJira>,
  parsed: JiraDraft,
  index: number,
  keys: ReadonlyMap<string, string> = new Map(),
  trace?: JiraTraceRequest,
): ReturnType<typeof executeJiraDraftItem> {
  const entry = parsed.items[index];
  if (entry === undefined) throw new Error("item");
  return executeJiraDraftItem(
    entry,
    keys,
    {
      invocationId: "draft",
      correlationId: "draft",
      signal: new AbortController().signal,
      beforeEffect: () => true,
    },
    {
      deployment: "data-center",
      baseUrl: "https://jira.example.invalid",
      http: jira.http,
      issueTemplates: () => permissiveJiraTemplates(["SYN"], SYNTHETIC_ISSUE_TYPES),
    },
    trace,
  );
}

describe("executeJiraDraftItem", () => {
  it("serializes explicit Markdown before trace while retaining raw draft identity and replay", async () => {
    const jira = syntheticJira({ labels: true, description: true });
    const description = {
      format: "markdown",
      text: "## Requirement\nExact body\n## Acceptance criteria\n* one\n* two",
    };
    const parsed = draft([item("a", { fields: { summary: "Item a", description } })]);
    const raw = JSON.stringify(parsed);
    const footer = "----\nKeiko traceability\nRequirement: REQ-1\nEnd of Keiko traceability";
    const trace: JiraTraceRequest = {
      labels: [],
      footer,
      footerStart: "----\nKeiko traceability",
      footerEnd: "End of Keiko traceability",
      replaceLabelPrefixes: [],
    };
    expect(await runItem(jira, parsed, 0, new Map(), trace)).toMatchObject({
      ok: true,
      descriptionConvertedHeadingCount: 2,
    });
    expect(jira.issues[0]?.fields.description).toBe(
      `h2. Requirement\nExact body\nh2. Acceptance criteria\n* one\n* two\n\n${footer}`,
    );
    expect(JSON.stringify(parsed)).toBe(raw);
    const replay = await runItem(jira, parsed, 0, new Map(), trace);
    expect(replay.ok).toBe(true);
    expect(replay).not.toHaveProperty("descriptionConvertedHeadingCount");
    expect(jira.http.mock.calls.filter(([request]) => request.method === "POST")).toHaveLength(1);
  });
  it("creates the item with its identity label and reconciles a second run without a write", async () => {
    const jira = syntheticJira({ labels: true });
    const parsed = draft([item("epic")]);
    await expect(runItem(jira, parsed, 0)).resolves.toEqual({
      ok: true,
      receipt: { issueKey: "SYN-1", issueId: "10001" },
    });
    const identity = jiraDraftIdentity(parsed.items[0] ?? (undefined as never));
    expect(jira.issues[0]?.fields.labels).toEqual([
      identity,
      identity.replace("keiko-draft-", "keiko-draft-v2-"),
    ]);
    const writes = (): number =>
      jira.http.mock.calls.filter(([request]) => request.method !== "GET").length;
    expect(writes()).toBe(1);
    await expect(runItem(jira, parsed, 0)).resolves.toEqual({
      ok: true,
      receipt: { issueKey: "SYN-1", issueId: "10001" },
    });
    expect(writes()).toBe(1);
    expect(jira.queries.slice(-2)).toEqual([
      `project = 10000 AND issuetype = 10001 AND (labels = "${identity}" OR labels = "${identity.replace("keiko-draft-", "keiko-draft-v2-")}")`,
      'project = 10000 AND issuetype = 10001 AND summary ~ "\\"Item epic\\""',
    ]);
  });

  it("keeps labels the model chose beside the identity label", async () => {
    const jira = syntheticJira({ labels: true });
    const parsed = draft([{ ...item("a"), fields: { summary: "Item a", labels: ["req-7"] } }]);
    await runItem(jira, parsed, 0);
    expect(jira.issues[0]?.fields.labels).toEqual([
      "req-7",
      jiraDraftIdentity(parsed.items[0] ?? (undefined as never)),
      expect.stringMatching(/^keiko-draft-v2-[0-9a-f]{20}$/u),
    ]);
  });

  it("reconciles by exact summary when the create screen has no labels field", async () => {
    const existing: StoredIssue = {
      key: "SYN-1",
      id: "10001",
      fields: { summary: "Item a", description: null },
    };
    const near: StoredIssue = { key: "SYN-2", id: "10002", fields: { summary: "Item a (copy)" } };
    const jira = syntheticJira({ labels: false, existing: [existing, near] });
    await expect(runItem(jira, draft([item("a")]), 0)).resolves.toEqual({
      ok: true,
      receipt: { issueKey: "SYN-1", issueId: "10001" },
    });
    expect(jira.queries.at(-1)).toBe(
      'project = 10000 AND issuetype = 10001 AND summary ~ "\\"Item a\\""',
    );
  });

  it("refuses an ambiguous identity instead of guessing", async () => {
    const twin = (key: string, id: string): StoredIssue => ({
      key,
      id,
      fields: { summary: "Item a" },
    });
    const jira = syntheticJira({
      labels: false,
      existing: [twin("SYN-1", "10001"), twin("SYN-2", "10002")],
    });
    await expect(runItem(jira, draft([item("a")]), 0)).resolves.toEqual({
      ok: false,
      reason: "conflict",
    });
    expect(jira.http.mock.calls.every(([request]) => request.method === "GET")).toBe(true);
  });

  it("refuses an item whose referenced item has no key yet, before any request", async () => {
    const jira = syntheticJira({ labels: true });
    const parsed = draft([
      item("epic"),
      item("sub", { parent: { fieldId: "parent", ref: "epic" } }),
    ]);
    await expect(runItem(jira, parsed, 1)).resolves.toMatchObject({
      ok: false,
      reason: "field-validation",
    });
    expect(jira.http).not.toHaveBeenCalled();
    await expect(runItem(jira, parsed, 1, new Map([["epic", "SYN-9"]]))).resolves.toMatchObject({
      ok: true,
    });
    expect(jira.issues.at(-1)?.fields.parent).toEqual({ key: "SYN-9" });
  });

  it("is unavailable outside Jira Data Center", async () => {
    const jira = syntheticJira({ labels: true });
    const entry = draft([item("a")]).items[0];
    if (entry === undefined) throw new Error("item");
    await expect(
      executeJiraDraftItem(
        entry,
        new Map(),
        {
          invocationId: "d",
          correlationId: "d",
          signal: new AbortController().signal,
          beforeEffect: () => true,
        },
        { deployment: "cloud", baseUrl: "https://jira.example.invalid", http: jira.http },
      ),
    ).resolves.toEqual({ ok: false, reason: "unavailable" });
  });
});

function writes(jira: ReturnType<typeof syntheticJira>): number {
  return jira.http.mock.calls.filter(([request]) => request.method !== "GET").length;
}
function stored(index: number, summary: string): StoredIssue {
  return {
    key: `SYN-${String(index + 1)}`,
    id: String(10001 + index),
    fields: { summary, description: null },
  };
}
/** Issues whose summary contains the item's, as Jira's text match returns them before the exact one. */
function nearMatches(count: number): StoredIssue[] {
  return Array.from({ length: count }, (_, index) =>
    stored(index, `Item a (copy ${String(index)})`),
  );
}

describe("a reconciled item is complete only with its requested links (review)", () => {
  const LINK = (issueKey: string): Record<string, unknown> => ({
    type: "Relates",
    direction: "outward",
    issueKey,
  });
  const ON_ISSUE = (issueKey: string): Record<string, unknown> => ({
    type: { name: "Relates", inward: "relates to", outward: "relates to" },
    outwardIssue: { key: issueKey },
  });
  const existing = (issuelinks: unknown): StoredIssue => ({
    key: "SYN-1",
    id: "10001",
    fields: { summary: "Item a", description: null, issuelinks },
  });
  const linked = item("a", { links: [LINK("SYN-7"), LINK("SYN-8"), LINK("SYN-9")] });

  it("names the issue and the links still missing, and sends nothing, on a new turn after a failed further link", async () => {
    const jira = syntheticJira({
      labels: false,
      existing: [existing([ON_ISSUE("SYN-7")])],
    });
    const result = await runItem(jira, draft([linked]), 0);
    expect(result).toEqual({
      ok: false,
      reason: "conflict",
      detail: { messages: [expect.stringContaining("jira.edit")] },
      receipt: { issueKey: "SYN-1", issueId: "10001" },
      links: {
        requested: 3,
        created: 1,
        unconfirmed: false,
        missing: [LINK("SYN-8"), LINK("SYN-9")],
      },
    });
    expect(writes(jira)).toBe(0);
  });

  it("completes the item as existing when every requested link is on the issue", async () => {
    const jira = syntheticJira({
      labels: false,
      existing: [existing(["SYN-7", "SYN-8", "SYN-9"].map(ON_ISSUE))],
    });
    await expect(runItem(jira, draft([linked]), 0)).resolves.toMatchObject({
      ok: true,
      receipt: { issueKey: "SYN-1", issueId: "10001" },
      links: { requested: 3, created: 3, missing: [], unconfirmed: false },
    });
    expect(writes(jira)).toBe(0);
  });

  it("reads nothing more for an item that asks for no links", async () => {
    const jira = syntheticJira({ labels: false, existing: [existing([])] });
    await expect(runItem(jira, draft([item("a")]), 0)).resolves.toEqual({
      ok: true,
      receipt: { issueKey: "SYN-1", issueId: "10001" },
    });
    expect(jira.http.mock.calls.some(([request]) => request.url.endsWith("/issue/SYN-1"))).toBe(
      false,
    );
  });

  it("does not treat a partial link entry as evidence that links are missing", async () => {
    const jira = syntheticJira({ labels: false, existing: [existing([{}])] });
    const result = await runItem(jira, draft([linked]), 0);
    expect(result).toMatchObject({ ok: false, links: { unconfirmed: true } });
    expect(writes(jira)).toBe(0);
  });

  it("cannot confirm the links of an unreadable issue and says so instead of completing", async () => {
    const jira = syntheticJira({ labels: false, existing: [existing([])] });
    jira.http.mockImplementation((request) => {
      const url = new URL(request.url);
      if (request.method === "GET" && url.pathname.endsWith("/issue/SYN-1"))
        return Promise.resolve(response({}, 404));
      return Promise.resolve(
        response(
          url.pathname.endsWith("/search")
            ? {
                startAt: 0,
                maxResults: 50,
                total: 1,
                issues: [
                  { key: "SYN-1", id: "10001", fields: { summary: "Item a", description: null } },
                ],
              }
            : {
                values: BASE_FIELDS,
                start: 0,
                size: BASE_FIELDS.length,
                last: true,
                total: BASE_FIELDS.length,
              },
        ),
      );
    });
    const result = await runItem(jira, draft([linked]), 0);
    if (result.ok) throw new Error("Missing readback refusal");
    expect(result.detail?.messages?.[0]).toContain("Retry");
    expect(result.detail?.messages?.[0]).not.toContain("jira.edit");
    expect(result).toMatchObject({
      ok: false,
      receipt: { issueKey: "SYN-1" },
      links: { requested: 3, created: 0, unconfirmed: true },
    });
    expect(writes(jira)).toBe(0);
  });
});

describe("a draft item's identity binds its relation scope", () => {
  const sibling = (ref: string, parentKey: string): Record<string, unknown> => ({
    ...item(ref),
    fields: { summary: "Implement logging" },
    parent: { fieldId: "parent", issueKey: parentKey },
  });

  const milestone = (ref: string, description: string): Record<string, unknown> =>
    item(ref, { fields: { summary: "Milestone", description } });

  it.each([true, false])(
    "distinguishes a root from an existing child (labels: %s)",
    async (labels) => {
      const jira = syntheticJira({ labels });
      const child = draft([sibling("child", "SYN-90")]);
      const root = draft([item("root", { fields: { summary: "Implement logging" } })]);
      await expect(runItem(jira, child, 0)).resolves.toMatchObject({ ok: true });
      await expect(runItem(jira, root, 0)).resolves.toMatchObject({
        ok: true,
        receipt: { issueKey: "SYN-2" },
      });
      await expect(runItem(jira, root, 0)).resolves.toMatchObject({
        ok: true,
        receipt: { issueKey: "SYN-2" },
      });
      expect(writes(jira)).toBe(2);
      const summaries = jira.http.mock.calls
        .map(([request]) => new URL(request.url).searchParams)
        .filter((params) => params.get("jql")?.includes("summary ~"));
      expect(summaries.every((params) => params.get("fields")?.split(",").includes("parent"))).toBe(
        true,
      );
    },
  );

  it("refuses a child whose parent evidence is withheld during root recovery", async () => {
    const jira = syntheticJira({ labels: true });
    await runItem(jira, draft([sibling("child", "SYN-90")]), 0);
    const issue = jira.issues[0];
    if (!issue) throw new Error("Missing child");
    delete issue.fields.parent;
    const root = draft([item("root", { fields: { summary: "Implement logging" } })]);
    await expect(runItem(jira, root, 0)).resolves.toMatchObject({ ok: false, reason: "conflict" });
    expect(writes(jira)).toBe(1);
  });

  it.each([true, false])(
    "refuses an unreadable parent during root recovery (labels: %s)",
    async (labels) => {
      const jira = syntheticJira({ labels });
      await runItem(jira, draft([sibling("child", "SYN-90")]), 0);
      const issue = jira.issues[0];
      if (!issue) throw new Error("Missing child");
      issue.fields.parent = { id: "10090" };
      const root = draft([item("root", { fields: { summary: "Implement logging" } })]);
      await expect(runItem(jira, root, 0)).resolves.toEqual({
        ok: false,
        reason: "malformed-payload",
      });
      expect(writes(jira)).toBe(1);
    },
  );

  it("refuses a copied versioned sibling marker before writing", async () => {
    const second = milestone("two", "Blue");
    const marker = draft([milestone("one", "Blue"), second]).items[1]?.identity.replace(
      "keiko-draft-",
      "keiko-draft-v2-",
    );
    const parsed = draft([
      item("one", { fields: { summary: "Milestone", description: "Blue", labels: [marker] } }),
      second,
    ]);
    const jira = syntheticJira({ labels: true, description: true });
    expect(await runItem(jira, parsed, 0)).toMatchObject({ ok: false, reason: "field-validation" });
    expect(writes(jira)).toBe(0);
  });

  it.each([true, false])(
    "refuses multiple markers on a stored sibling (already assigned %s)",
    async (assigned) => {
      const parsed = draft([milestone("one", "Blue"), milestone("two", "Blue")]);
      const labels = parsed.items.map((entry) =>
        entry.identity.replace("keiko-draft-", "keiko-draft-v2-"),
      );
      const existing = [
        {
          key: "SYN-1",
          id: "10001",
          fields: { summary: "Milestone", description: "Blue", labels },
        },
      ];
      const jira = syntheticJira({ labels: true, description: true, existing });
      expect(
        await runItem(jira, parsed, 1, assigned ? new Map([["one", "SYN-1"]]) : new Map()),
      ).toMatchObject({ ok: false, reason: "conflict" });
      expect(writes(jira)).toBe(0);
    },
  );

  it("does not assign a single marked issue to another draft ref", async () => {
    const parsed = draft([milestone("one", "Blue")]);
    const jira = syntheticJira({ labels: true, description: true });
    expect(await runItem(jira, parsed, 0)).toMatchObject({ ok: true });
    expect(await runItem(jira, parsed, 0, new Map([["already", "SYN-1"]]))).toMatchObject({
      ok: false,
      reason: "conflict",
    });
    expect(writes(jira)).toBe(1);
  });

  it.each(["", "Blue"])(
    "recovers a shifted versioned sibling with description %j",
    async (description) => {
      const siblings = ["a", "b", "c"].map((ref) => milestone(ref, description));
      const parsed = draft(siblings);
      const jira = syntheticJira({ labels: true, description: true });
      const keys = new Map<string, string>();
      for (const [index, entry] of parsed.items.entries()) {
        const key = "SYN-" + String(index + 1);
        expect(await runItem(jira, parsed, index, keys)).toMatchObject({
          ok: true,
          receipt: { issueKey: key },
        });
        keys.set(entry.ref, key);
      }
      jira.issues.splice(1, 1);
      const retry = draft([milestone("a", description), milestone("c", description)]);
      expect(await runItem(jira, retry, 0)).toMatchObject({
        ok: true,
        receipt: { issueKey: "SYN-1" },
      });
      expect(await runItem(jira, retry, 1, new Map([["a", "SYN-1"]]))).toMatchObject({
        ok: true,
        receipt: { issueKey: "SYN-3" },
      });
      expect(writes(jira)).toBe(3);
    },
  );

  it("refuses a shifted marker reserved by a remaining identical sibling", async () => {
    const parsed = draft(["a", "b", "c"].map((ref) => milestone(ref, "Blue")));
    const jira = syntheticJira({ labels: true, description: true });
    for (const index of [0, 1, 2])
      expect(await runItem(jira, parsed, index)).toMatchObject({ ok: true });
    jira.issues.splice(0, 1);
    const retry = draft([milestone("b", "Blue"), milestone("c", "Blue")]);
    expect(await runItem(jira, retry, 0)).toMatchObject({ ok: false, reason: "conflict" });
    expect(await runItem(jira, retry, 1, new Map())).toMatchObject({
      ok: false,
      reason: "conflict",
    });
    expect(writes(jira)).toBe(3);
  });

  it.each(["current", "legacy"])(
    "checks the whole %s sibling group after an exclusion",
    async (generation) => {
      const siblings = ["a", "b", "c", "d"].map((ref) => milestone(ref, "Blue"));
      const original = draft(siblings);
      const existing = original.items.slice(1).map((entry, index) => ({
        key: "SYN-" + String(index + 2),
        id: String(10002 + index),
        fields: {
          summary: "Milestone",
          description: "Blue",
          labels:
            generation === "current"
              ? [entry.identity, entry.identity.replace("keiko-draft-", "keiko-draft-v2-")]
              : [entry.previousIdentity],
        },
      }));
      const jira = syntheticJira({ labels: true, description: true, existing });
      const retry = draft(siblings.slice(1));
      for (const index of [1, 2, 3]) {
        expect(await runItem(jira, original, index)).toMatchObject({
          ok: true,
          receipt: { issueKey: "SYN-" + String(index + 1) },
        });
      }
      for (const index of [1, 2, 0]) {
        expect(await runItem(jira, retry, index)).toMatchObject({ ok: false, reason: "conflict" });
      }
      expect(writes(jira)).toBe(0);
    },
  );

  it.each([true, false])(
    "keeps mixed sibling positions together across an exclusion (current first %s)",
    async (currentFirst) => {
      const siblings = ["a", "b", "c"].map((ref) => milestone(ref, "Blue"));
      const original = draft(siblings);
      const existing = original.items.slice(1).map((entry, index) => ({
        key: "SYN-" + String(index + 2),
        id: String(10002 + index),
        fields: {
          summary: "Milestone",
          description: "Blue",
          labels:
            (index === 0) === currentFirst
              ? [
                  entry.identity,
                  entry.previousIdentity,
                  entry.identity.replace("keiko-draft-", "keiko-draft-v2-"),
                ]
              : [entry.previousIdentity],
        },
      }));
      const jira = syntheticJira({ labels: true, description: true, existing });
      const retry = draft(siblings.slice(1));
      for (const index of [1, 2]) {
        expect(await runItem(jira, original, index)).toMatchObject({
          ok: true,
          receipt: { issueKey: "SYN-" + String(index + 1) },
        });
      }
      for (const index of [0, 1]) {
        expect(await runItem(jira, retry, index)).toMatchObject({ ok: false, reason: "conflict" });
      }
      expect(writes(jira)).toBe(0);
    },
  );

  it("binds a recovered position to the same stored issue across a mixed retry", async () => {
    const earlier = draft(["Red", "Green", "Blue"].map((color) => milestone(color, color)));
    const retry = draft([milestone("a", "Blue"), milestone("b", "Blue")]);
    const old = {
      key: "SYN-1",
      id: "10001",
      fields: {
        summary: "Milestone",
        description: "Blue",
        labels: [earlier.items[2]?.previousIdentity],
      },
    };
    const jira = syntheticJira({ labels: true, description: true, existing: [old] });
    expect(await runItem(jira, retry, 0)).toMatchObject({
      ok: true,
      receipt: { issueKey: "SYN-1" },
    });
    expect(await runItem(jira, retry, 1, new Map([["a", "SYN-1"]]))).toMatchObject({
      ok: true,
      receipt: { issueKey: "SYN-2" },
    });
    jira.issues.splice(0, 1, { ...old, key: "SYN-3", id: "10003" });
    for (const index of [0, 1])
      expect(await runItem(jira, retry, index)).toMatchObject({ ok: false, reason: "conflict" });
    expect(writes(jira)).toBe(1);
  });

  it.each([0, 98, 99])(
    "retains a shifted current sibling with %i user labels on the next create",
    async (count) => {
      const earlier = draft(["a", "b", "c"].map((ref) => milestone(ref, "Blue")));
      const marker = earlier.items[2]?.identity.replace("keiko-draft-", "keiko-draft-v2-");
      const labels = Array.from({ length: count }, (_, i) => "tag-" + String(i));
      const retry = draft([
        milestone("a", "Blue"),
        item("b", { fields: { summary: "Milestone", description: "Blue", labels } }),
      ]);
      const existing = [
        {
          key: "SYN-1",
          id: "10001",
          fields: { summary: "Milestone", description: "Blue", labels: [marker] },
        },
      ];
      const jira = syntheticJira({ labels: true, description: true, existing });
      for (const index of [0, 1, 0, 1]) {
        const keys = index === 1 ? new Map([["a", "SYN-1"]]) : new Map<string, string>();
        const attempt = await runItem(jira, retry, index, keys);
        if (count === 99 && index === 1)
          expect(attempt).toMatchObject({ ok: false, reason: "field-validation" });
        else
          expect(attempt).toMatchObject({
            ok: true,
            receipt: { issueKey: "SYN-" + String(index + 1) },
          });
      }
      expect(writes(jira)).toBe(count === 99 ? 0 : 1);
    },
  );

  it("refuses user-provided sibling evidence on create", async () => {
    const parsed = draft([
      item("a", {
        fields: { summary: "Milestone", labels: ["keiko-draft-prior-" + "a".repeat(20)] },
      }),
    ]);
    const jira = syntheticJira({ labels: true, description: true });
    expect(await runItem(jira, parsed, 0)).toMatchObject({ ok: false, reason: "field-validation" });
    expect(writes(jira)).toBe(0);
  });

  it("reuses exact identical children when the parent has no labels", async () => {
    const plan = draft([
      milestone("p", "Parent"),
      ...["a", "b"].map((ref) =>
        item(ref, {
          fields: { summary: "Child", description: "Blue" },
          parent: { fieldId: "parent", ref: "p" },
        }),
      ),
    ]);
    const jira = syntheticJira({
      labels: true,
      description: true,
      existing: [
        { key: "SYN-1", id: "10001", fields: { summary: "Milestone", description: "Parent" } },
      ],
    });
    for (const index of [1, 2, 1, 2]) {
      const keys = new Map([["p", "SYN-1"]]);
      if (index === 2) keys.set("a", "SYN-2");
      expect(await runItem(jira, plan, index, keys)).toMatchObject({
        ok: true,
        receipt: { issueKey: "SYN-" + String(index + 1) },
      });
    }
    expect(writes(jira)).toBe(2);
  });

  it("keeps separately described children distinct under a parent without labels", async () => {
    const parent = milestone("p", "Parent");
    const plan = (description: string): JiraDraft =>
      draft([
        parent,
        item("c", {
          fields: { summary: "Child", description },
          parent: { fieldId: "parent", ref: "p" },
        }),
      ]);
    const jira = syntheticJira({
      labels: true,
      description: true,
      existing: [
        { key: "SYN-1", id: "10001", fields: { summary: "Milestone", description: "Parent" } },
      ],
    });
    const keys = new Map([["p", "SYN-1"]]);
    for (const [index, color] of ["Red", "Blue"].entries()) {
      expect(await runItem(jira, plan(color), 1, keys)).toMatchObject({
        ok: true,
        receipt: { issueKey: "SYN-" + String(index + 2) },
      });
    }
    expect(writes(jira)).toBe(2);
  });

  it("does not give the second identical parent's historical key to the first", async () => {
    const parsed = draft([milestone("one", "Blue"), milestone("two", "Blue")]);
    const existing = [
      {
        key: "SYN-2",
        id: "10002",
        fields: {
          summary: "Milestone",
          description: "Blue",
          labels: [parsed.items[1]?.previousIdentity],
        },
      },
    ];
    const jira = syntheticJira({ labels: true, description: true, existing });
    expect(await runItem(jira, parsed, 0)).toMatchObject({ ok: false, reason: "conflict" });
    expect(await runItem(jira, parsed, 1)).toMatchObject({
      ok: true,
      receipt: { issueKey: "SYN-2" },
    });
    expect(writes(jira)).toBe(0);
  });

  it("retains an exact historical key across an earlier deselection", async () => {
    const parsed = draft(["a", "b", "c"].map((ref) => milestone(ref, "Blue")));
    const existing = [1, 2].map((n) => ({
      key: "SYN-" + String(n),
      id: String(10000 + n),
      fields: {
        summary: "Milestone",
        description: "Blue",
        labels: [parsed.items[n]?.previousIdentity],
      },
    }));
    const jira = syntheticJira({ labels: true, description: true, existing });
    expect(await runItem(jira, parsed, 1)).toMatchObject({
      ok: true,
      receipt: { issueKey: "SYN-1" },
    });
    expect(writes(jira)).toBe(0);
  });

  it("recovers an exact child from its resolved parent even without parent labels", async () => {
    const parsed = draft([
      milestone("p", "Blue"),
      item("c", { parent: { fieldId: "parent", ref: "p" } }),
    ]);
    const existing = [
      { key: "SYN-1", id: "10001", fields: { summary: "Milestone", description: "Blue" } },
      {
        key: "SYN-2",
        id: "10002",
        fields: {
          summary: "Item c",
          description: null,
          parent: { key: "SYN-1" },
          labels: [parsed.items[1]?.previousIdentity],
        },
      },
    ];
    const jira = syntheticJira({ labels: true, description: true, existing });
    expect(await runItem(jira, parsed, 1, new Map([["p", "SYN-1"]]))).toMatchObject({
      ok: true,
      receipt: { issueKey: "SYN-2" },
    });
    expect(writes(jira)).toBe(0);
  });

  it.each([
    { description: "", current: false },
    { description: "Original description", current: false },
    { description: "", current: true },
    { description: "Original description", current: true },
  ])(
    "separates a linked issue carrying a single label ($description, current $current) from unlinked work",
    async ({ description, current }) => {
      const fields = { summary: "Item a", ...(description === "" ? {} : { description }) };
      const linked = draft([
        item("a", { fields, links: [{ type: "Blocks", direction: "outward", issueKey: "SYN-7" }] }),
      ]);
      const existing = [
        {
          key: "SYN-1",
          id: "10001",
          fields: {
            ...fields,
            description: description || null,
            labels: [
              current
                ? linked.items[0]?.identity.replace("keiko-draft-", "keiko-draft-v2-")
                : linked.items[0]?.identity,
            ],
            issuelinks: [{ type: { name: "Blocks" }, outwardIssue: { key: "SYN-7" } }],
          },
        },
      ];
      const jira = syntheticJira({ labels: true, description: true, existing });
      expect(await runItem(jira, draft([item("a", { fields })]), 0)).toMatchObject({
        ok: true,
        receipt: { issueKey: "SYN-2" },
      });
      expect(writes(jira)).toBe(1);
    },
  );

  it.each([true, false])(
    "requires a verified unlinked marker when the link field is missing (unlinked %s)",
    async (unlinked) => {
      const linked = (key: string): Record<string, unknown> =>
        item("a", { links: [{ type: "Blocks", direction: "outward", issueKey: key }] });
      const old = draft([unlinked ? item("a") : linked("SYN-8")]);
      const marker = old.items[0]?.identity.replace("keiko-draft-", "keiko-draft-v2-");
      const existing = [
        {
          key: "SYN-1",
          id: "10001",
          fields: { summary: "Item a", description: null, labels: [marker] },
        },
      ];
      const jira = syntheticJira({ labels: true, existing });
      const result = await runItem(jira, draft([linked("SYN-7")]), 0);
      expect(result).toMatchObject(
        unlinked ? { ok: true, receipt: { issueKey: "SYN-2" } } : { ok: false, reason: "conflict" },
      );
      expect(writes(jira)).toBe(unlinked ? 1 : 0);
    },
  );

  it.each(
    [
      undefined,
      [],
      [{ type: { name: "Blocks" }, outwardIssue: { key: "SYN-8" } }],
      [{ type: { name: "Blocks" }, outwardIssue: { key: "SYN-7" }, inwardIssue: { key: "SYN-8" } }],
      [{ type: { name: "Blocks" } }],
    ].map((issuelinks) => ({ issuelinks })),
  )("keeps an unproven link scope in conflict ($issuelinks)", async ({ issuelinks }) => {
    const linked = draft([
      item("a", { links: [{ type: "Blocks", direction: "outward", issueKey: "SYN-7" }] }),
    ]);
    const existing = [
      {
        key: "SYN-1",
        id: "10001",
        fields: {
          summary: "Item a",
          description: null,
          labels: [linked.items[0]?.identity],
          issuelinks,
        },
      },
    ];
    const jira = syntheticJira({ labels: true, existing });
    expect(await runItem(jira, draft([item("a")]), 0)).toMatchObject({
      ok: false,
      reason: "conflict",
    });
    expect(writes(jira)).toBe(0);
  });

  it.each(["", "Planned"])(
    "reserves the last label slot after tracing a %j description",
    async (description) => {
      const labels = Array.from({ length: 98 }, (_, i) => "tag-" + String(i));
      const parsed = draft([
        item("a", {
          fields: { summary: "Item a", labels, ...(description === "" ? {} : { description }) },
        }),
      ]);
      const jira = syntheticJira({ labels: true, description: true });
      const trace = {
        labels: ["req"],
        footer: "----\nKeiko traceability\nRequirement: REQ-NEW\nEnd of Keiko traceability",
        footerStart: "----\nKeiko traceability",
        footerEnd: "End of Keiko traceability",
        replaceLabelPrefixes: [],
      };
      for (const index of [0, 0])
        expect(await runItem(jira, parsed, index, new Map(), trace)).toMatchObject({
          ok: true,
          receipt: { issueKey: "SYN-1" },
        });
      expect(jira.issues[0]?.fields.labels).toEqual([
        ...labels,
        "req",
        parsed.items[0]?.identity.replace("keiko-draft-", "keiko-draft-v2-"),
      ]);
      expect(writes(jira)).toBe(1);
    },
  );

  it.each([true, false])(
    "reconciles an appended trace and checks literal text (labels %s)",
    async (labels) => {
      const trace = {
        labels: [],
        footer: "----\nKeiko traceability\nRequirement: REQ-NEW\nEnd of Keiko traceability",
        footerStart: "----\nKeiko traceability",
        footerEnd: "End of Keiko traceability",
        replaceLabelPrefixes: [],
      };
      const parsed = draft([milestone("p", "Topic\n" + trace.footerStart + "\nLiteral")]);
      const jira = syntheticJira({ labels, description: true });
      for (const index of [0, 0])
        expect(await runItem(jira, parsed, index, new Map(), trace)).toMatchObject({
          ok: true,
          receipt: { issueKey: "SYN-1" },
        });
      const saved = jira.issues[0]?.fields;
      if (saved === undefined) throw new Error("Missing created issue");
      saved.description = String(saved.description).replace("Literal", "Changed");
      expect(await runItem(jira, parsed, 0, new Map(), trace)).toMatchObject({
        ok: false,
        reason: "conflict",
      });
      expect(writes(jira)).toBe(1);
    },
  );

  it("assigns the same identity across reordered drafts only to the same described work", () => {
    const red = milestone("red", "Topic red");
    const blue = milestone("blue", "Topic blue");
    const both = draft([red, blue]).items.map(jiraDraftIdentity);
    expect(both).toEqual(draft([blue, red]).items.map(jiraDraftIdentity).reverse());
    expect(both[1]).toBe(draft([milestone("other", "Topic blue")]).items[0]?.identity);
    expect(both[0]).not.toBe(both[1]);
  });

  it("never reuses a different description when labels are unavailable", async () => {
    const jira = syntheticJira({ labels: false, description: true });
    await runItem(jira, draft([milestone("red", "Topic red")]), 0);
    const result = await runItem(jira, draft([milestone("blue", "Topic blue")]), 0);
    expect(result).toMatchObject({ ok: false, reason: "conflict" });
    expect(writes(jira)).toBe(1);
    expect(await runItem(jira, draft([milestone("same", "Topic red")]), 0)).toMatchObject({
      ok: true,
      receipt: { issueKey: "SYN-1" },
    });
  });

  it.each([true, false])(
    "requires a returned blank description before reusing an empty draft (labels: %s)",
    async (labels) => {
      const empty = draft([item("empty", { fields: { summary: "Milestone" } })]);
      const fields: Record<string, unknown> = {
        summary: "Milestone",
        ...(labels ? { labels: [empty.items[0]?.identity] } : {}),
      };
      const jira = syntheticJira({
        labels,
        description: true,
        existing: [{ key: "SYN-7", id: "10007", fields }],
      });
      expect(await runItem(jira, empty, 0)).toMatchObject({ ok: false });
      expect(writes(jira)).toBe(0);
      fields.description = null;
      expect(await runItem(jira, empty, 0)).toMatchObject({
        ok: true,
        receipt: { issueKey: "SYN-7", issueId: "10007" },
      });
      expect(writes(jira)).toBe(0);
    },
  );

  it("keeps a shifted sibling with an omitted description from authorizing a create", async () => {
    const jira = syntheticJira({ labels: true, description: true });
    const first = item("first", { fields: { summary: "Milestone" } });
    const last = item("last", { fields: { summary: "Milestone" } });
    await runItem(jira, draft([first, last]), 1);
    const issue = jira.issues[0];
    if (!issue) throw new Error("Missing sibling");
    delete issue.fields.description;
    expect(await runItem(jira, draft([last]), 0)).toMatchObject({ ok: false });
    expect(writes(jira)).toBe(1);
  });

  it.each(["SYN-90", { key: "SYN-90" }, { id: "10090" }])(
    "requires the explicit draft relation for a direct parent %j",
    (parent) => {
      const fields = { summary: "Milestone", parent };
      expect(parseJiraDraft({ items: [item("child", { fields })] })).toBeUndefined();
    },
  );

  it.each([true, false])(
    "does not reuse a root for an issue-valued custom field (labels: %s)",
    async (labels) => {
      const jira = syntheticJira({ labels });
      const root = draft([item("root", { fields: { summary: "Milestone" } })]);
      await runItem(jira, root, 0);
      const fields = { summary: "Milestone", customfield_10001: "SYN-90" };
      const child = draft([item("child", { fields })]);
      const result = await runItem(jira, child, 0);
      if (labels) expect(result).toMatchObject({ ok: false, reason: "conflict" });
      else expect(result).toMatchObject({ ok: true, receipt: { issueKey: "SYN-2" } });
      expect(writes(jira)).toBe(labels ? 1 : 2);
    },
  );

  it.each([true, false])(
    "separates a root from a stored Epic Link on the create screen (labels: %s)",
    async (labels) => {
      const jira = syntheticJira({ labels });
      const fields = { summary: "Milestone" };
      const child = item("child", {
        fields,
        parent: { fieldId: "customfield_10001", issueKey: "SYN-90" },
      });
      expect(await runItem(jira, draft([child]), 0)).toMatchObject({ ok: true });
      const root = draft([item("root", { fields })]);
      expect(await runItem(jira, root, 0)).toMatchObject({
        ok: true,
        receipt: { issueKey: "SYN-2" },
      });
      expect(writes(jira)).toBe(2);
      const searches = jira.http.mock.calls.filter(([req]) => req.url.includes("/search?"));
      expect(new URL(searches.at(-1)?.[0].url ?? "").searchParams.get("fields")).toContain(
        "customfield_10001",
      );
    },
  );

  it.each([true, false])(
    "creates and recovers a literal Epic Link without losing the relation (labels: %s)",
    async (labels) => {
      const jira = syntheticJira({ labels });
      const fields = { summary: "Milestone", customfield_10001: "SYN-90" };
      const child = draft([item("child", { fields })]);
      for (const attempt of [1, 2]) {
        expect(await runItem(jira, child, 0), String(attempt)).toMatchObject({
          ok: true,
          receipt: { issueKey: "SYN-1" },
        });
      }
      expect(jira.issues[0]?.fields.customfield_10001).toBe("SYN-90");
      expect(writes(jira)).toBe(1);
    },
  );

  it.each([true, false])(
    "stops when a returned Epic Link has no issue key (labels: %s)",
    async (labels) => {
      const jira = syntheticJira({ labels });
      const fields = { summary: "Milestone", customfield_10001: "SYN-90" };
      const child = draft([item("child", { fields })]);
      await runItem(jira, child, 0);
      const issue = jira.issues[0];
      if (!issue) throw new Error("Missing child");
      issue.fields.customfield_10001 = { id: "10090" };
      await expect(runItem(jira, child, 0)).resolves.toEqual({
        ok: false,
        reason: "malformed-payload",
      });
      expect(writes(jira)).toBe(1);
    },
  );

  it("checks a pre-upgrade label against the stored description before reusing its key", async () => {
    const previous = draft([item("old", { fields: { summary: "Milestone" } })]).items[0];
    const jira = syntheticJira({
      labels: true,
      description: true,
      existing: [
        {
          key: "SYN-7",
          id: "10007",
          fields: { summary: "Milestone", description: "Topic red", labels: [previous?.identity] },
        },
      ],
    });
    expect(await runItem(jira, draft([milestone("red", "Topic red")]), 0)).toMatchObject({
      ok: true,
      receipt: { issueKey: "SYN-7" },
    });
    const blue = draft([milestone("blue", "Topic blue")]);
    const empty = draft([item("empty", { fields: { summary: "Milestone" } })]);
    const mixed = draft([
      milestone("red", "Topic red"),
      item("empty", { fields: { summary: "Milestone" } }),
    ]);
    for (const [parsed, index, key] of [
      [blue, 0, "SYN-2"],
      [empty, 0, "SYN-3"],
      [mixed, 1, "SYN-3"],
      [blue, 0, "SYN-2"],
    ] as const) {
      expect(await runItem(jira, parsed, index)).toMatchObject({
        ok: true,
        receipt: { issueKey: key },
      });
    }
    expect(writes(jira)).toBe(2);
  });

  it.each(["", "\n\nKeep the closing text"])(
    "retries a replaced trace block with suffix %j",
    async (suffix) => {
      const jira = syntheticJira({ labels: true, description: true });
      const trace = {
        labels: [],
        footer: "----\nKeiko traceability\nRequirement: REQ-NEW\nEnd of Keiko traceability",
        footerStart: "----\nKeiko traceability",
        footerEnd: "End of Keiko traceability",
        replaceLabelPrefixes: [],
      };
      const previous = trace.footer.replace("REQ-NEW", "REQ-OLD");
      const parsed = draft([milestone("red", `Topic red\n\n${previous}${suffix}`)]);
      expect(await runItem(jira, parsed, 0, new Map(), trace)).toMatchObject({ ok: true });
      expect(jira.issues[0]?.fields.description).toBe(`Topic red\n\n${trace.footer}${suffix}`);
      expect(await runItem(jira, parsed, 0, new Map(), trace)).toMatchObject({
        ok: true,
        receipt: { issueKey: "SYN-1" },
      });
      expect(writes(jira)).toBe(1);
    },
  );

  it.each([true, false])(
    "preserves blank and described siblings on reorder and subset (blank first %s)",
    async (first) => {
      const jira = syntheticJira({ labels: true, description: true });
      const blank = item("empty", { fields: { summary: "Milestone" } });
      const red = milestone("red", "Topic red");
      const items = first ? [blank, red] : [red, blank];
      const initial = draft(items);
      const reversed = draft([...items].reverse());
      for (const index of [0, 1])
        expect(await runItem(jira, initial, index)).toMatchObject({ ok: true });
      for (const [index, entry] of items.entries()) {
        const expected = { ok: true, receipt: { issueKey: `SYN-${String(index + 1)}` } };
        expect(await runItem(jira, reversed, 1 - index)).toMatchObject(expected);
        expect(await runItem(jira, draft([entry]), 0)).toMatchObject(expected);
      }
      expect(writes(jira)).toBe(2);
    },
  );

  it("leaves a label that an earlier writer can find on described work", async () => {
    const jira = syntheticJira({ labels: true, description: true });
    const parsed = draft([milestone("red", "Topic red")]);
    const old = draft([item("red", { fields: { summary: "Milestone" } })]).items[0];
    expect(await runItem(jira, parsed, 0)).toMatchObject({ ok: true });
    expect(jira.issues[0]?.fields.labels).toEqual(
      expect.arrayContaining([parsed.items[0]?.identity, old?.identity]),
    );
  });

  it("refuses distinct keys across the two identity generations even when the work matches", async () => {
    const parsed = draft([milestone("red", "Topic red")]);
    const current = parsed.items[0];
    const existing = [current?.identity, current?.previousIdentity].map((label, index) => ({
      key: `SYN-${String(index + 1)}`,
      id: String(10001 + index),
      fields: { summary: "Milestone", description: "Topic red", labels: [label] },
    }));
    const jira = syntheticJira({ labels: true, description: true, existing });
    expect(await runItem(jira, parsed, 0)).toMatchObject({ ok: false, reason: "conflict" });
    expect(writes(jira)).toBe(0);
  });

  it.each(["siblings", "ambiguous", "incomplete"] as const)(
    "matches a shifted legacy label by its occurrence among identical work (%s)",
    async (scenario) => {
      const blue = milestone("blue", "Topic blue");
      // Only a position outside this retry's two reserved slots can shift freely.
      const prior = draft([milestone("red", "Topic red"), milestone("green", "Topic green"), blue]);
      const retry = draft([blue, milestone("second", "Topic blue")]);
      const shifted = prior.items[2]?.previousIdentity;
      const fields = { summary: "Milestone", description: "Topic blue" };
      const primary = retry.items[0]?.identity;
      const legacy = {
        key: "SYN-1",
        id: "10001",
        fields: {
          ...(scenario === "incomplete" ? { summary: "Milestone" } : fields),
          labels: [shifted],
        },
      };
      const current = {
        key: "SYN-2",
        id: "10002",
        fields: {
          ...fields,
          labels: [primary, primary?.replace("keiko-draft-", "keiko-draft-v2-")],
        },
      };
      const existing = scenario === "ambiguous" ? [legacy, current] : [legacy];
      const jira = syntheticJira({ labels: true, description: true, existing });
      if (scenario !== "siblings") {
        expect(await runItem(jira, retry, 0)).toMatchObject({ ok: false, reason: "conflict" });
        expect(writes(jira)).toBe(0);
        return;
      }
      for (const index of [0, 1, 0, 1]) {
        const keys = index === 1 ? new Map([["blue", "SYN-1"]]) : new Map<string, string>();
        expect(await runItem(jira, retry, index, keys)).toMatchObject({
          ok: true,
          receipt: { issueKey: index === 0 ? "SYN-1" : "SYN-2" },
        });
      }
      expect(writes(jira)).toBe(1);
    },
  );

  it.each([
    { count: 1, current: false },
    { count: 500, current: false },
    { count: 1, current: true },
    { count: 500, current: true },
  ])(
    "retains a directly matched occurrence after $count deselections (current $current)",
    async ({ count, current }) => {
      const retry = draft(
        Array.from({ length: count + 1 }, (_, index) =>
          milestone(`blue${String(index)}`, "Topic blue"),
        ),
      );
      const label = current
        ? retry.items[count]?.identity.replace("keiko-draft-", "keiko-draft-v2-")
        : retry.items[count]?.previousIdentity;
      const existing = [
        {
          key: "SYN-1",
          id: "10001",
          fields: {
            summary: "Milestone",
            description: "Topic blue",
            labels: [label],
          },
        },
      ];
      const jira = syntheticJira({ labels: true, description: true, existing });
      expect(await runItem(jira, retry, count)).toMatchObject({
        ok: true,
        receipt: { issueKey: "SYN-1" },
      });
      const subset = draft([milestone("blue", "Topic blue")]);
      expect(await runItem(jira, subset, 0)).toMatchObject(
        count === 1
          ? { ok: true, receipt: { issueKey: "SYN-1" } }
          : { ok: false, reason: "conflict" },
      );
      expect(writes(jira)).toBe(0);
    },
  );

  it.each([true, false])(
    "refuses a second write when a remaining position cannot be verified (current %s)",
    async (current) => {
      const all = Array.from({ length: 501 }, (_, index) =>
        milestone(`blue${String(index)}`, "Topic blue"),
      );
      const prior = draft(all);
      const existing = [0, 500].map((position, index) => ({
        key: `SYN-${String(index + 1)}`,
        id: String(10001 + index),
        fields: {
          summary: "Milestone",
          description: "Topic blue",
          labels: [
            current
              ? prior.items[position]?.identity.replace("keiko-draft-", "keiko-draft-v2-")
              : prior.items[position]?.previousIdentity,
          ],
        },
      }));
      const jira = syntheticJira({ labels: true, description: true, existing });
      const retry = draft(all.slice(0, 2));
      expect(await runItem(jira, retry, 1, new Map([["blue0", "SYN-1"]]))).toMatchObject({
        ok: false,
        reason: "conflict",
      });
      expect(writes(jira)).toBe(0);
    },
  );

  it("recognizes the generated trace when replaying without labels", async () => {
    const jira = syntheticJira({ labels: false, description: true });
    const trace = {
      labels: [],
      footer: "----\nKeiko traceability\nRequirement: REQ-1\nEnd of Keiko traceability",
      footerStart: "----\nKeiko traceability",
      footerEnd: "End of Keiko traceability",
      replaceLabelPrefixes: [],
    };
    const parsed = draft([milestone("red", "Topic red")]);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      expect(await runItem(jira, parsed, 0, new Map(), trace)).toMatchObject({
        ok: true,
        receipt: { issueKey: "SYN-1" },
      });
    }
    expect(writes(jira)).toBe(1);
  });

  it("separates items that share a summary but hang from different parents or relations", () => {
    const parsed = draft([
      sibling("one", "SYN-90"),
      sibling("two", "SYN-91"),
      { ...item("plain"), fields: { summary: "Implement logging" } },
      {
        ...item("related"),
        fields: { summary: "Implement logging" },
        links: [{ type: "Relates", direction: "outward", issueKey: "SYN-90" }],
      },
    ]);
    const identities = parsed.items.map(jiraDraftIdentity);
    expect(new Set(identities).size).toBe(identities.length);
  });

  it("derives a child's identity from its parent item, not from the draft-local reference", () => {
    const childIdentity = (epicSummary: string, epicRef: string, childRef: string): string => {
      const parsed = draft([
        { ...item(epicRef), fields: { summary: epicSummary } },
        {
          ...item(childRef),
          fields: { summary: "Child" },
          parent: { fieldId: "parent", ref: epicRef },
        },
      ]);
      return jiraDraftIdentity(parsed.items[1] ?? (undefined as never));
    };
    expect(childIdentity("Epic", "e1", "c1")).toBe(childIdentity("Epic", "other", "second"));
    expect(childIdentity("Another epic", "e1", "c1")).not.toBe(childIdentity("Epic", "e1", "c1"));
  });

  it.each([true, false])(
    "creates each of two same-summary items under its own parent, then reconciles both (labels: %s)",
    async (labels) => {
      const jira = syntheticJira({ labels });
      const parsed = draft([sibling("one", "SYN-90"), sibling("two", "SYN-91")]);
      await expect(runItem(jira, parsed, 0)).resolves.toMatchObject({
        ok: true,
        receipt: { issueKey: "SYN-1" },
      });
      await expect(runItem(jira, parsed, 1)).resolves.toMatchObject({
        ok: true,
        receipt: { issueKey: "SYN-2" },
      });
      expect(writes(jira)).toBe(2);
      expect(jira.issues.map((issue) => issue.fields.parent)).toEqual([
        { key: "SYN-90" },
        { key: "SYN-91" },
      ]);
      await expect(runItem(jira, parsed, 0)).resolves.toMatchObject({
        ok: true,
        receipt: { issueKey: "SYN-1" },
      });
      await expect(runItem(jira, parsed, 1)).resolves.toMatchObject({
        ok: true,
        receipt: { issueKey: "SYN-2" },
      });
      expect(writes(jira)).toBe(2);
    },
  );

  it("keeps two identical siblings as two issues", async () => {
    const jira = syntheticJira({ labels: true });
    const parsed = draft([sibling("one", "SYN-90"), sibling("two", "SYN-90")]);
    await runItem(jira, parsed, 0);
    await expect(runItem(jira, parsed, 1)).resolves.toMatchObject({
      ok: true,
      receipt: { issueKey: "SYN-2" },
    });
    expect(writes(jira)).toBe(2);
  });

  // An unlabelled search sees only project, type, summary and parent, so these items would all
  // reconcile to the first one's issue: one issue where the draft asked for two.
  it.each([
    ["identical siblings", [sibling("one", "SYN-90"), sibling("two", "SYN-90")]],
    [
      "items that differ only by a link",
      [
        { ...item("plain"), fields: { summary: "Implement logging" } },
        {
          ...item("related"),
          fields: { summary: "Implement logging" },
          links: [{ type: "Relates", direction: "outward", issueKey: "SYN-90" }],
        },
      ],
    ],
  ])("refuses %s without a labels field before any write", async (_name, items) => {
    const jira = syntheticJira({ labels: false });
    const parsed = draft(items);
    for (const index of [0, 1])
      await expect(runItem(jira, parsed, index)).resolves.toMatchObject({
        ok: false,
        reason: "conflict",
      });
    expect(writes(jira)).toBe(0);
  });

  it("still creates an unlabelled item whose summary and parent are unique in the draft", async () => {
    const jira = syntheticJira({ labels: false });
    const parsed = draft([sibling("one", "SYN-90"), sibling("two", "SYN-91")]);
    expect(parsed.items.map((entry) => entry.unlabelledTwin)).toEqual([false, false]);
    await expect(runItem(jira, parsed, 0)).resolves.toMatchObject({ ok: true });
  });
});

describe("a draft item's identity search is complete or refused", () => {
  const exact = (index: number): StoredIssue => stored(index, "Item a");

  it.each([10, 11])("applies the ten-page limit to %i one-row summary pages", async (total) => {
    const jira = syntheticJira({ labels: true });
    const original = jira.http.getMockImplementation();
    if (!original) throw new Error("Missing transport");
    const pages: number[] = [];
    jira.http.mockImplementation((request) => {
      const params = new URL(request.url).searchParams;
      if (!params.get("jql")?.includes("summary ~")) return original(request);
      const startAt = Number(params.get("startAt"));
      pages.push(startAt);
      return Promise.resolve(
        response({ startAt, maxResults: 1, total, issues: [stored(startAt, "Item a (copy)")] }),
      );
    });
    const result = await runItem(jira, draft([item("a")]), 0);
    expect(pages).toHaveLength(10);
    expect(result).toMatchObject(
      total === 10 ? { ok: true } : { ok: false, reason: "bounds-exceeded" },
    );
    expect(writes(jira)).toBe(total === 10 ? 1 : 0);
  });

  it("finds the exact match on a later page instead of creating a duplicate", async () => {
    const near = nearMatches(JIRA_DRAFT_SEARCH_PAGE_SIZE + 5);
    const jira = syntheticJira({ labels: false, existing: [...near, exact(near.length)] });
    await expect(runItem(jira, draft([item("a")]), 0)).resolves.toEqual({
      ok: true,
      receipt: { issueKey: `SYN-${String(near.length + 1)}`, issueId: String(10001 + near.length) },
    });
    expect(writes(jira)).toBe(0);
    expect(jira.queries).toHaveLength(2);
  });

  it("detects a second exact match beyond the first page as a conflict", async () => {
    const near = nearMatches(JIRA_DRAFT_SEARCH_PAGE_SIZE + 5);
    const jira = syntheticJira({
      labels: false,
      existing: [exact(0), ...near.slice(1), exact(near.length)],
    });
    await expect(runItem(jira, draft([item("a")]), 0)).resolves.toEqual({
      ok: false,
      reason: "conflict",
    });
    expect(writes(jira)).toBe(0);
  });

  it("reads exactly as many candidates as the page ceiling allows", async () => {
    const ceiling = JIRA_DRAFT_SEARCH_PAGES_MAX * JIRA_DRAFT_SEARCH_PAGE_SIZE;
    const near = nearMatches(ceiling - 1);
    const jira = syntheticJira({ labels: false, existing: [...near, exact(near.length)] });
    await expect(runItem(jira, draft([item("a")]), 0)).resolves.toMatchObject({
      ok: true,
      receipt: { issueKey: `SYN-${String(ceiling)}` },
    });
    expect(writes(jira)).toBe(0);
    expect(jira.queries).toHaveLength(JIRA_DRAFT_SEARCH_PAGES_MAX);
  });

  it("refuses a search larger than the page ceiling instead of creating", async () => {
    const ceiling = JIRA_DRAFT_SEARCH_PAGES_MAX * JIRA_DRAFT_SEARCH_PAGE_SIZE;
    const jira = syntheticJira({ labels: false, existing: nearMatches(ceiling + 1) });
    await expect(runItem(jira, draft([item("a")]), 0)).resolves.toEqual({
      ok: false,
      reason: "bounds-exceeded",
    });
    expect(writes(jira)).toBe(0);
  });

  it("refuses a malformed page instead of treating the item as absent", async () => {
    const jira = syntheticJira({ labels: false });
    const original = jira.http.getMockImplementation();
    if (original === undefined) throw new Error("expected the synthetic transport");
    jira.http.mockImplementation((request) =>
      request.url.includes("/search") ? Promise.resolve(response({ total: 1 })) : original(request),
    );
    await expect(runItem(jira, draft([item("a")]), 0)).resolves.toEqual({
      ok: false,
      reason: "malformed-payload",
    });
    expect(writes(jira)).toBe(0);
  });

  const inconsistentPages: readonly (readonly [string, Record<string, unknown>])[] = [
    [
      "an empty page before the total is reached",
      { startAt: 0, maxResults: 50, total: 1, issues: [] },
    ],
    [
      "a page that starts elsewhere than requested",
      { startAt: 50, maxResults: 50, total: 1, issues: [{ key: "SYN-1", id: "10001" }] },
    ],
    ["a page that states no start", { maxResults: 50, total: 0, issues: [] }],
    [
      "more issues than the page size it states",
      {
        startAt: 0,
        maxResults: 1,
        total: 2,
        issues: [
          { key: "SYN-1", id: "10001" },
          { key: "SYN-2", id: "10002" },
        ],
      },
    ],
    [
      "more issues than the total",
      { startAt: 0, maxResults: 50, total: 0, issues: [{ key: "SYN-1", id: "10001" }] },
    ],
    ["a total that is not a count", { startAt: 0, maxResults: 50, total: "1", issues: [] }],
    ["a page size that is not a count", { startAt: 0, maxResults: -1, total: 0, issues: [] }],
    [
      "an exact match without a numeric id",
      {
        startAt: 0,
        maxResults: 50,
        total: 1,
        issues: [{ key: "SYN-1", fields: { summary: "Item a" } }],
      },
    ],
    [
      "an exact match without a key",
      {
        startAt: 0,
        maxResults: 50,
        total: 1,
        issues: [{ id: "10001", fields: { summary: "Item a" } }],
      },
    ],
    [
      "a candidate with a non-numeric id beside a valid one",
      {
        startAt: 0,
        maxResults: 50,
        total: 2,
        issues: [
          { key: "SYN-1", id: "10001", fields: { summary: "Item a" } },
          { key: "SYN-2", id: "x", fields: { summary: "Other" } },
        ],
      },
    ],
  ];
  it.each(inconsistentPages)(
    "refuses %s instead of treating the item as absent",
    async (_, body) => {
      const jira = syntheticJira({ labels: false });
      const original = jira.http.getMockImplementation();
      if (original === undefined) throw new Error("expected the synthetic transport");
      jira.http.mockImplementation((request) =>
        request.url.includes("/search") ? Promise.resolve(response(body)) : original(request),
      );
      await expect(runItem(jira, draft([item("a")]), 0)).resolves.toEqual({
        ok: false,
        reason: "malformed-payload",
      });
      expect(writes(jira)).toBe(0);
    },
  );

  it("still treats a complete empty search as absence and creates", async () => {
    const jira = syntheticJira({ labels: false });
    await expect(runItem(jira, draft([item("a")]), 0)).resolves.toMatchObject({ ok: true });
    expect(writes(jira)).toBe(1);
  });
});

describe("findJiraDraftItem", () => {
  it("recovers an item's key read-only, and reports one that is gone as not found", async () => {
    const jira = syntheticJira({ labels: true });
    const parsed = draft([item("a")]);
    const entry = parsed.items[0];
    if (entry === undefined) throw new Error("item");
    const connection = {
      deployment: "data-center" as const,
      baseUrl: "https://jira.example.invalid",
      http: jira.http,
    };
    const context = {
      invocationId: "d",
      correlationId: "d",
      signal: new AbortController().signal,
      beforeEffect: (): boolean => true,
    };
    await expect(findJiraDraftItem(entry, new Map(), context, connection)).resolves.toEqual({
      ok: false,
      reason: "not-found",
    });
    await runItem(jira, parsed, 0);
    await expect(findJiraDraftItem(entry, new Map(), context, connection)).resolves.toEqual({
      ok: true,
      receipt: { issueKey: "SYN-1", issueId: "10001" },
    });
    expect(writes(jira)).toBe(1);
  });
});

it("retains full collision-safe Knowledge references and refuses over-bound or unsafe values", () => {
  const reference = `${"a".repeat(32)}:${"R".repeat(80)}/AC20`;
  const parsed = parseJiraDraft({ items: [item("source", { requirementIds: [reference] })] });
  expect(parsed?.items[0]?.requirementIds).toEqual([reference]);
  for (const invalid of ["r".repeat(121), `${reference}\n`, `${reference}?`])
    expect(
      parseJiraDraft({ items: [item("invalid", { requirementIds: [invalid] })] }),
    ).toBeUndefined();
});
