import { describe, expect, it, vi } from "vitest";
import {
  permissiveJiraTemplates,
  SYNTHETIC_ISSUE_TYPES,
  type JiraTestTemplateSet,
} from "../../../tests/support/jira-test-templates.js";

const NO_TEMPLATES: JiraTestTemplateSet = { templates: [], unreadable: 0 };
import type { JiraMutationOperation } from "@oscharko-dev/keiko-contracts/runtime/atlassian-connectors";
import type { CatalogJsonObject } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import type { AtlassianHttpBodyPort, AtlassianHttpBodyResult } from "./atlassian-http-port.js";
import { executeJiraManagedMutation, nativeRequestBody } from "./jira-managed-mutations.js";
import type { JiraAttachmentSource } from "./jira-attachments.js";
import { jiraEditAlreadyHeld } from "./jira-mutation-confirmation.js";

import {
  field,
  FIXTURE_PROJECT_ISSUE_TYPES,
  REQUIRED_CUSTOM,
  FIELDS,
  LABEL_FIELD,
  LINKS_FIELD,
  response,
  fixtureRead,
  fixtureWrite,
  type SyntheticJira,
} from "../../../tests/support/jira-managed-remote.js";

it("keeps the stored Jira work and parent visible to draft searches", () => {
  const state: SyntheticJira = { fields: { summary: "Task" }, comment: "" };
  const search = (): unknown => {
    const result = fixtureRead("/rest/api/2/search", state);
    if (result.kind !== "response") throw new Error("Expected a Jira search response");
    return JSON.parse(result.bodyText);
  };
  expect(search()).toMatchObject({ issues: [{ fields: { description: null } }] });
  const fields = { description: "Different work", parent: { key: "SYN-2" }, labels: ["tracked"] };
  fixtureWrite("/rest/api/2/issue/SYN-1", JSON.stringify({ fields }), state);
  expect(search()).toMatchObject({ issues: [{ fields }] });
});

const ALREADY_HELD = {
  ok: false,
  reason: "conflict",
  receipt: { issueKey: "SYN-1" },
  detail: { unchanged: true, messages: ["SYN-1 already holds this. Nothing was written."] },
};
function fixture(attachmentSource?: JiraAttachmentSource): {
  controller: AbortController;
  beforeEffect: ReturnType<typeof vi.fn<() => boolean>>;
  http: ReturnType<typeof vi.fn<AtlassianHttpBodyPort>>;
  run: (
    operation: JiraMutationOperation,
    args: CatalogJsonObject,
  ) => ReturnType<typeof executeJiraManagedMutation>;
} {
  const state: SyntheticJira = {
    fields: {
      summary: "Original",
      assignee: { name: "previous-user" },
      status: { id: "1" },
      labels: ["initial"],
    },
    comment: "",
  };
  const http = vi.fn<AtlassianHttpBodyPort>((request) => {
    const path = new URL(request.url).pathname;
    return Promise.resolve(
      request.method === "GET"
        ? fixtureRead(path, state)
        : fixtureWrite(path, request.bodyJson, state, request.upload),
    );
  });
  let templates: JiraTestTemplateSet = NO_TEMPLATES;
  const controller = new AbortController();
  const beforeEffect = vi.fn(() => true);
  return {
    controller,
    beforeEffect,
    http,
    run: (operation, args): ReturnType<typeof executeJiraManagedMutation> => {
      // A creation needs a template of its type (#4354); the edits and transitions below are
      // about their own mechanics, and a library with no template leaves them on the plain path.
      templates =
        operation === "jira.create"
          ? permissiveJiraTemplates(["SYN"], SYNTHETIC_ISSUE_TYPES)
          : NO_TEMPLATES;
      return executeJiraManagedMutation(
        operation,
        args,
        {
          invocationId: "synthetic",
          correlationId: "synthetic",
          signal: controller.signal,
          beforeEffect,
        },
        {
          deployment: "data-center",
          baseUrl: "https://jira.example.invalid/context",
          http,
          issueTemplates: () => templates,
          ...(attachmentSource === undefined ? {} : { attachmentSource }),
        },
      );
    },
  };
}
// #4357 AC3: a metadata refusal with no sentence of its own carries one sentence per closed reason,
// pinned exactly (they replace the bare shape these expectations used to pin).
const FIELD_SENTENCES = {
  "required-field":
    "The field named in fieldId is required: send a value for it as jira.create-fields or jira.edit-fields lists it. This write was not made.",
  "invalid-operation":
    "The operation sent for the field named in fieldId is not offered for it: use one the field list shows. This write was not made.",
  "invalid-field":
    "The value sent for the field named in fieldId does not fit its type: send it as jira.create-fields or jira.edit-fields lists it. This write was not made.",
} as const;

it.each(["project", "issuetype"])("rejects a caller routing override in fields.%s", async (id) => {
  const f = fixture();
  // A routing override is refused before HTTP and named; it moved here from the malformed-argument
  // table, which asserts refusals without detail.
  for (const override of [
    { id: "10002" },
    { id: "999" },
    { key: "OTHER" },
    { id: "10000", key: "SYN" },
    "10000",
  ]) {
    expect(
      await f.run("jira.create", {
        projectId: "10000",
        issueTypeId: "10000",
        fields: { summary: "Synthetic", customfield_10000: "Required", [id]: override },
      }),
    ).toMatchObject({
      ok: false,
      reason: "field-validation",
      detail: { fieldId: id, validation: "invalid-field" },
    });
  }
  expect(f.http).not.toHaveBeenCalled();
});
it("creates once when fields only restate projectId and issueTypeId (Qwen, 2026-11-01)", async () => {
  const f = fixture();
  expect(
    await f.run("jira.create", {
      projectId: "10000",
      issueTypeId: "10001",
      fields: {
        summary: "Synthetic",
        customfield_10000: "Required",
        project: { id: "10000" },
        issuetype: { id: "10001" },
      },
    }),
  ).toEqual({ ok: true, receipt: { issueKey: "SYN-1", issueId: "10001" } });
  const posted = f.http.mock.calls.filter(([request]) => request.method === "POST");
  expect(posted).toHaveLength(1);
  const body = JSON.parse(posted[0]?.[0].bodyJson ?? "null") as { readonly fields?: unknown };
  expect(body.fields).toEqual({
    project: { id: "10000" },
    issuetype: { id: "10001" },
    summary: "Synthetic",
    customfield_10000: "Required",
  });
});

it("accepts a restated issue type in another letter case, as one create (S17 of #4173)", async () => {
  // Qwen wrote `issueType: { id }` beside issueTypeId into every item; Jira has no such field.
  const f = fixture();
  expect(
    await f.run("jira.create", {
      projectId: "10000",
      issueTypeId: "10001",
      fields: { summary: "Synthetic", customfield_10000: "Required", issueType: { id: "10001" } },
    }),
  ).toEqual({ ok: true, receipt: { issueKey: "SYN-1", issueId: "10001" } });
  const posted = f.http.mock.calls.filter(([request]) => request.method === "POST");
  const body = JSON.parse(posted[0]?.[0].bodyJson ?? "null") as { readonly fields?: unknown };
  expect(body.fields).toEqual({
    project: { id: "10000" },
    issuetype: { id: "10001" },
    summary: "Synthetic",
    customfield_10000: "Required",
  });
});

it.each(["summary", "customfield_10000"])(
  "does not widen an immutable ordinary field %s",
  async (id) => {
    const f = fixture();
    f.http.mockResolvedValueOnce(
      response({
        values: FIELDS.map((value) =>
          value.fieldId === id ? { ...value, operations: [] } : value,
        ),
        startAt: 0,
        maxResults: 100,
        isLast: true,
        total: FIELDS.length,
      }),
    );
    expect(
      await f.run("jira.create", {
        projectId: "10000",
        issueTypeId: "10001",
        fields: { summary: "Synthetic", customfield_10000: "Required" },
      }),
    ).toEqual({
      ok: false,
      reason: "field-validation",
      detail: {
        fieldId: id,
        fieldName: id,
        validation: "invalid-operation",
        messages: [FIELD_SENTENCES["invalid-operation"]],
      },
    });
    expect(f.http.mock.calls.map(([request]) => request.method)).toEqual(["GET"]);
  },
);

it("keeps selected routing references inside current metadata allowed values", async () => {
  const f = fixture();
  f.http.mockResolvedValueOnce(
    response({
      values: FIELDS.map((value) =>
        value.fieldId === "issuetype"
          ? { ...value, operations: [], allowedValues: [{ id: "10002", name: "Other" }] }
          : value,
      ),
      startAt: 0,
      maxResults: 100,
      isLast: true,
      total: FIELDS.length,
    }),
  );
  expect(
    await f.run("jira.create", {
      projectId: "10000",
      issueTypeId: "10001",
      fields: { summary: "Synthetic", customfield_10000: "Required" },
    }),
  ).toEqual({
    ok: false,
    reason: "field-validation",
    detail: {
      fieldId: "issuetype",
      fieldName: "issuetype",
      validation: "invalid-field",
      messages: [FIELD_SENTENCES["invalid-field"]],
    },
  });
  expect(f.http.mock.calls.map(([request]) => request.method)).toEqual(["GET"]);
});
it.each(["legacy", "current", "immutable-current"])(
  "creates through %s paged metadata and numeric routing identities",
  async (format) => {
    const f = fixture();
    if (format !== "legacy")
      f.http.mockResolvedValueOnce(
        response({
          values:
            format === "immutable-current"
              ? FIELDS.map((value) =>
                  value.fieldId === "issuetype" ? { ...value, operations: [] } : value,
                )
              : FIELDS,
          startAt: 0,
          maxResults: 100,
          isLast: true,
          total: FIELDS.length,
        }),
      );
    expect(
      await f.run("jira.create", {
        projectId: "10000",
        issueTypeId: "10001",
        fields: { summary: "Synthetic", customfield_10000: "Required" },
      }),
    ).toEqual({ ok: true, receipt: { issueKey: "SYN-1", issueId: "10001" } });
    // The metadata read, the project and issue-type reads that name what a template governs, the
    // POST and its readback.
    expect(f.http.mock.calls.map(([request]) => request.method)).toEqual([
      "GET",
      "GET",
      "GET",
      "POST",
      "GET",
    ]);
    expect(f.http.mock.calls[0]?.[0].url).toContain(
      "/context/rest/api/2/issue/createmeta/10000/issuetypes/10001?startAt=0&maxResults=100",
    );
    expect(
      JSON.parse(
        f.http.mock.calls.find(([request]) => request.method !== "GET")?.[0].bodyJson ?? "null",
      ),
    ).toEqual({
      fields: {
        project: { id: "10000" },
        issuetype: { id: "10001" },
        summary: "Synthetic",
        customfield_10000: "Required",
      },
      update: {},
    });
  },
);
it("edits only fields available in freshly retrieved edit metadata", async () => {
  const f = fixture();
  expect(await f.run("jira.edit", { issueKey: "SYN-1", fields: { summary: "Changed" } })).toEqual({
    ok: true,
    receipt: { issueKey: "SYN-1" },
  });
  expect(f.http.mock.calls.map(([request]) => request.method)).toEqual([
    "GET",
    "GET",
    "PUT",
    "GET",
  ]);
  expect(
    JSON.parse(
      f.http.mock.calls.find(([request]) => request.method !== "GET")?.[0].bodyJson ?? "null",
    ),
  ).toEqual({
    fields: { summary: "Changed" },
    update: {},
  });
});
it("confirms changed label membership while preserving unrelated labels", async () => {
  const f = fixture();
  expect(
    await f.run("jira.edit", {
      issueKey: "SYN-1",
      updates: [{ fieldId: "labels", operation: "add", value: "triage" }],
    }),
  ).toEqual({ ok: true, receipt: { issueKey: "SYN-1" } });
  expect(f.http.mock.calls.filter(([request]) => request.method === "PUT")).toHaveLength(1);
});
it("writes nothing for a label operation whose final membership already holds", async () => {
  const f = fixture();
  expect(
    await f.run("jira.edit", {
      issueKey: "SYN-1",
      updates: [{ fieldId: "labels", operation: "add", value: "initial" }],
    }),
  ).toEqual(ALREADY_HELD);
  expect(f.http.mock.calls.filter(([request]) => request.method === "PUT")).toHaveLength(0);
});
it("compares replaced label sets independently of their returned order", async () => {
  const f = fixture();
  const original = f.http.getMockImplementation();
  let written = false;
  f.http.mockImplementation(async (request) => {
    const result = await original?.(request);
    if (request.method === "PUT") written = true;
    else if (written && request.method === "GET")
      return response({ id: "10001", key: "SYN-1", fields: { labels: ["b", "a"] } });
    return result ?? response({}, 500);
  });
  expect(await f.run("jira.edit", { issueKey: "SYN-1", fields: { labels: ["a", "b"] } })).toEqual({
    ok: true,
    receipt: { issueKey: "SYN-1" },
  });
});
it("confirms explicit clearing without treating omitted fields as clears", async () => {
  const f = fixture();
  expect(await f.run("jira.edit", { issueKey: "SYN-1", fields: { labels: null } })).toEqual({
    ok: true,
    receipt: { issueKey: "SYN-1" },
  });
  const body = f.http.mock.calls.find(([request]) => request.method === "PUT")?.[0].bodyJson;
  expect(JSON.parse(body ?? "null")).toEqual({ fields: { labels: null }, update: {} });
});
it("submits required transition fields and the transition in the same POST", async () => {
  const f = fixture();
  expect(
    await f.run("jira.transition", {
      issueKey: "SYN-1",
      transitionId: "31",
      fields: { customfield_10000: "Screen value" },
    }),
  ).toEqual({ ok: true, receipt: { issueKey: "SYN-1", transitionId: "31" } });
  expect(f.http.mock.calls.map(([request]) => request.method)).toEqual([
    "GET",
    "GET",
    "POST",
    "GET",
  ]);
  expect(
    JSON.parse(
      f.http.mock.calls.find(([request]) => request.method !== "GET")?.[0].bodyJson ?? "null",
    ),
  ).toEqual({
    transition: { id: "31" },
    fields: { customfield_10000: "Screen value" },
    update: {},
  });
});
it("assigns a current active user with Assign permission without depending on edit metadata", async () => {
  const f = fixture();
  expect(await f.run("jira.assign", { issueKey: "SYN-1", assigneeName: "synthetic-user" })).toEqual(
    { ok: true, receipt: { issueKey: "SYN-1" } },
  );
  expect(f.http.mock.calls.map(([request]) => request.method)).toEqual([
    "GET",
    "GET",
    "PUT",
    "GET",
  ]);
  expect(f.http.mock.calls[0]?.[0].url).toContain("/user/assignable/search?");
  expect(
    JSON.parse(
      f.http.mock.calls.find(([request]) => request.method !== "GET")?.[0].bodyJson ?? "null",
    ),
  ).toEqual({
    name: "synthetic-user",
  });
});
it("clears an assignee only when current metadata permits clearing", async () => {
  const f = fixture();
  expect(await f.run("jira.assign", { issueKey: "SYN-1", clearAssignee: true })).toEqual({
    ok: true,
    receipt: { issueKey: "SYN-1" },
  });
  expect(
    JSON.parse(
      f.http.mock.calls.find(([request]) => request.method !== "GET")?.[0].bodyJson ?? "null",
    ),
  ).toEqual({ name: null });
});
it("writes Data Center plain text comments and requires the returned comment identity", async () => {
  const f = fixture();
  expect(await f.run("jira.comment", { issueKey: "SYN-1", body: "Synthetic\ncomment" })).toEqual({
    ok: true,
    receipt: { issueKey: "SYN-1", commentId: "10002" },
  });
  expect(f.http).toHaveBeenCalledTimes(2);
  expect(JSON.parse(f.http.mock.calls[0]?.[0].bodyJson ?? "null")).toEqual({
    body: "Synthetic\ncomment",
  });
});
it("retains the acknowledged comment identity when readback admission is revoked", async () => {
  const f = fixture();
  const original = f.http.getMockImplementation();
  if (original === undefined) throw new Error("Expected fixture");
  f.http.mockImplementation(async (request) => {
    const result = await original(request);
    if (request.method === "POST") f.beforeEffect.mockReturnValue(false);
    return result;
  });
  expect(await f.run("jira.comment", { issueKey: "SYN-1", body: "Synthetic comment" })).toEqual({
    ok: false,
    reason: "effect-denied",
    receipt: { issueKey: "SYN-1", commentId: "10002" },
  });
  expect(
    f.http.mock.calls.map(([request]) => [request.method, new URL(request.url).pathname]),
  ).toEqual([["POST", "/context/rest/api/2/issue/SYN-1/comment"]]);
});
it.each(["jira.create", "jira.transition"] as const)(
  "refuses missing required fields for %s before any mutation",
  async (operation) => {
    const f = fixture();
    const args: CatalogJsonObject =
      operation === "jira.create"
        ? { projectId: "10000", issueTypeId: "10001", fields: { summary: "Synthetic" } }
        : { issueKey: "SYN-1", transitionId: "31", fields: {} };
    expect(await f.run(operation, args)).toEqual({
      ok: false,
      reason: "field-validation",
      detail: {
        fieldId: "customfield_10000",
        validation: "required-field",
        // The name Jira shows travels beside the id so a card can name the field (#4357 R08).
        fieldName: "customfield_10000",
        messages: [FIELD_SENTENCES["required-field"]],
      },
    });
    // A creation also reads the project and issue type that name the template it is judged by.
    expect(f.http.mock.calls.map(([request]) => request.method)).toEqual(
      operation === "jira.create" ? ["GET", "GET", "GET"] : ["GET"],
    );
  },
);
// Each refusal names the argument and how to send it again (#4173): a bare `field-validation`
// left Qwen retrying the same create; the refusal still happens before any HTTP.
type ArgumentRefusalRow = [
  JiraMutationOperation,
  CatalogJsonObject,
  { readonly fieldId?: string; readonly validation: string },
];
const UNSUPPORTED = { validation: "unsupported-field" } as const;
it.each([
  [
    "jira.create",
    { projectId: "10000/other", issueTypeId: "10001", fields: {} },
    { fieldId: "projectId", validation: "required-field" },
  ],
  [
    "jira.edit",
    { issueKey: "SYN-1", fields: { project: { id: "999" } } },
    // Named as the project it is, with the way out (#4354, L6), no longer as a malformed object.
    { fieldId: "project", validation: "unsupported-field" },
  ],
  [
    "jira.edit",
    { issueKey: "SYN-1", fields: {} },
    { fieldId: "fields", validation: "required-field" },
  ],
  [
    "jira.edit",
    { issueKey: "SYN-1", fields: { summary: "Allowed" }, credentials: "forbidden" },
    UNSUPPORTED,
  ],
  [
    "jira.transition",
    { issueKey: "SYN-1", transitionId: "31?extra", fields: {} },
    { fieldId: "transitionId", validation: "required-field" },
  ],
  ["jira.transition", { issueKey: "SYN-1", transitionId: "31", worklog: {} }, UNSUPPORTED],
  [
    "jira.comment",
    { issueKey: "SYN-1", body: { type: "doc" } },
    { fieldId: "body", validation: "required-field" },
  ],
  [
    "jira.comment",
    { issueKey: "SYN-1", body: " " },
    { fieldId: "body", validation: "required-field" },
  ],
  [
    "jira.comment",
    { issueKey: "SYN-1", body: "x".repeat(32769) },
    { fieldId: "body", validation: "required-field" },
  ],
  [
    "jira.comment",
    { issueKey: "../outside", body: "Synthetic" },
    { fieldId: "issueKey", validation: "required-field" },
  ],
  [
    "jira.assign",
    { issueKey: "SYN-1", assigneeName: "" },
    { fieldId: "assigneeName", validation: "required-field" },
  ],
  [
    "jira.assign",
    { issueKey: "SYN-1", assigneeName: "synthetic-user", baseUrl: "https://other.invalid" },
    UNSUPPORTED,
  ],
] satisfies ArgumentRefusalRow[])(
  "rejects malformed/routing/compound %s arguments before HTTP, naming the argument (%#)",
  async (operation, args, named) => {
    const f = fixture();
    expect(await f.run(operation, args)).toEqual({
      ok: false,
      reason: "field-validation",
      detail: { ...named, messages: [expect.stringMatching(/\S\. Nothing was changed\.$/u)] },
    });
    expect(f.http).not.toHaveBeenCalled();
  },
);
it("collects all create pages before validating a required field on a later page", async () => {
  const f = fixture();
  f.http
    .mockResolvedValueOnce(
      response({ values: FIELDS.slice(0, 2), start: 0, size: 100, last: false, total: 4 }),
    )
    .mockResolvedValueOnce(
      response({ values: FIELDS.slice(2), start: 2, size: 100, last: true, total: 4 }),
    );
  expect(
    await f.run("jira.create", {
      projectId: "10000",
      issueTypeId: "10001",
      fields: { summary: "Synthetic" },
    }),
  ).toEqual({
    ok: false,
    reason: "field-validation",
    detail: {
      fieldId: "customfield_10000",
      fieldName: "customfield_10000",
      validation: "required-field",
      messages: [FIELD_SENTENCES["required-field"]],
    },
  });
  // Two metadata pages, then the two identity reads that name the governing template.
  expect(f.http.mock.calls.map(([request]) => request.method)).toEqual([
    "GET",
    "GET",
    "GET",
    "GET",
  ]);
  expect(f.http.mock.calls[1]?.[0].url).toContain("startAt=2");
});
it("refuses duplicate fields across metadata pages instead of accepting incomplete capability data", async () => {
  const f = fixture();
  f.http
    .mockResolvedValueOnce(
      response({ values: FIELDS.slice(0, 2), start: 0, size: 100, last: false, total: 4 }),
    )
    .mockResolvedValueOnce(
      response({ values: FIELDS.slice(0, 2), start: 2, size: 100, last: true, total: 4 }),
    );
  expect(
    await f.run("jira.create", { projectId: "10000", issueTypeId: "10001", fields: {} }),
  ).toEqual({ ok: false, reason: "malformed-payload" });
  expect(f.http.mock.calls.map(([request]) => request.method)).toEqual(["GET", "GET"]);
});
it("bounds an upstream that never finishes its metadata pages", async () => {
  const f = fixture();
  f.http.mockImplementation((request) =>
    Promise.resolve(
      response({
        values: [FIELDS[0]],
        start: Number(new URL(request.url).searchParams.get("startAt")),
        size: 100,
        last: false,
      }),
    ),
  );
  expect(
    await f.run("jira.create", { projectId: "10000", issueTypeId: "10001", fields: {} }),
  ).toEqual({ ok: false, reason: "bounds-exceeded" });
  expect(f.http).toHaveBeenCalledTimes(10);
  expect(f.http.mock.calls.every(([request]) => request.method === "GET")).toBe(true);
});
it("does not fabricate a required unsupported plugin field", async () => {
  const f = fixture();
  f.http.mockResolvedValueOnce(
    response({
      values: [
        ...FIELDS,
        {
          ...field("customfield_10001", "string", true),
          name: "Plugin value",
          schema: { type: "string", custom: "unsupported:plugin" },
        },
      ],
      start: 0,
      size: 100,
      last: true,
    }),
  );
  expect(
    await f.run("jira.create", {
      projectId: "10000",
      issueTypeId: "10001",
      fields: { summary: "Synthetic", customfield_10000: "Required" },
    }),
  ).toEqual({
    ok: false,
    reason: "field-validation",
    detail: {
      validation: "required-field",
      fieldId: "customfield_10001",
      fieldName: "Plugin value",
      messages: [FIELD_SENTENCES["required-field"]],
    },
  });
  // The metadata read and the two identity reads that name what a template governs.
  expect(f.http).toHaveBeenCalledTimes(3);
});
it("revalidates metadata when edit operations change between actions", async () => {
  const f = fixture();
  const args = { issueKey: "SYN-1", fields: { summary: "Synthetic" } };
  expect((await f.run("jira.edit", args)).ok).toBe(true);
  f.http.mockResolvedValueOnce(
    response({
      fields: {
        summary: { ...field("summary", "string"), name: "Summary line", operations: [] },
      },
    }),
  );
  expect(await f.run("jira.edit", args)).toEqual({
    ok: false,
    reason: "field-validation",
    detail: {
      fieldId: "summary",
      fieldName: "Summary line",
      validation: "invalid-operation",
      messages: [FIELD_SENTENCES["invalid-operation"]],
    },
  });
  expect(f.http.mock.calls.map(([request]) => request.method)).toEqual([
    "GET",
    "GET",
    "PUT",
    "GET",
    "GET",
  ]);
});
it("keeps approved arguments stable while metadata is outstanding", async () => {
  const f = fixture();
  let release: ((value: AtlassianHttpBodyResult) => void) | undefined;
  f.http.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  );
  const args = { issueKey: "SYN-1", fields: { summary: "Approved" } };
  const pending = f.run("jira.edit", args);
  args.fields.summary = "Changed after admission";
  release?.(response({ fields: { summary: field("summary", "string") } }));
  expect((await pending).ok).toBe(true);
  expect(
    JSON.parse(
      f.http.mock.calls.find(([request]) => request.method !== "GET")?.[0].bodyJson ?? "null",
    ),
  ).toEqual({
    fields: { summary: "Approved" },
    update: {},
  });
});
it.each(["inactive", "unassign-forbidden"] as const)(
  "refuses an %s assignee without PUT",
  async (kind) => {
    const f = fixture();
    f.http.mockResolvedValueOnce(
      kind === "inactive"
        ? response([{ name: "synthetic-user", active: false }])
        : response({ fields: { assignee: field("assignee", "user", true) } }),
    );
    expect(
      await f.run("jira.assign", {
        issueKey: "SYN-1",
        ...(kind === "inactive" ? { assigneeName: "synthetic-user" } : { clearAssignee: true }),
      }),
    ).toMatchObject({
      ok: false,
      reason: "field-validation",
      detail:
        kind === "inactive"
          ? { fieldId: "assigneeName", validation: "invalid-field", messages: [expect.any(String)] }
          : { fieldId: "assignee", validation: "required-field" },
    });
    expect(f.http.mock.calls.map(([request]) => request.method)).toEqual(["GET"]);
  },
);
it.each([400, 401, 403, 429, 500, 503])(
  "does not retry mutation HTTP %i for POST or PUT",
  async (status) => {
    for (const operation of ["jira.comment", "jira.edit"] as const) {
      const f = fixture();
      const original = f.http.getMockImplementation();
      if (original === undefined) throw new Error("Expected HTTP fixture");
      f.http.mockImplementation((request) =>
        request.method === "GET" ? original(request) : Promise.resolve(response({}, status)),
      );
      const args: CatalogJsonObject =
        operation === "jira.comment"
          ? { issueKey: "SYN-1", body: "Synthetic" }
          : { issueKey: "SYN-1", fields: { summary: "Synthetic" } };
      expect((await f.run(operation, args)).ok).toBe(false);
      expect(f.http.mock.calls.filter(([request]) => request.method !== "GET")).toHaveLength(1);
    }
  },
);
it.each([
  [
    "jira.create",
    {
      projectId: "10000",
      issueTypeId: "10001",
      fields: { summary: "Synthetic", customfield_10000: "Required" },
    },
  ],
  ["jira.edit", { issueKey: "SYN-1", fields: { summary: "Synthetic" } }],
  ["jira.assign", { issueKey: "SYN-1", assigneeName: "synthetic-user" }],
  ["jira.comment", { issueKey: "SYN-1", body: "Synthetic" }],
  [
    "jira.transition",
    { issueKey: "SYN-1", transitionId: "31", fields: { customfield_10000: "Required" } },
  ],
] satisfies [JiraMutationOperation, CatalogJsonObject][])(
  "does not confirm an unexpected 200 response for %s",
  async (operation, args) => {
    const f = fixture();
    const original = f.http.getMockImplementation();
    if (original === undefined) throw new Error("Expected HTTP fixture");
    f.http.mockImplementation((request) =>
      request.method === "GET"
        ? original(request)
        : Promise.resolve(response({ key: "SYN-1", id: "10001" }, 200)),
    );
    expect(await f.run(operation, args)).toEqual({ ok: false, reason: "malformed-payload" });
  },
);
it("rechecks admission between fresh metadata and mutation dispatch", async () => {
  const f = fixture();
  f.beforeEffect.mockReturnValueOnce(true).mockReturnValue(false);
  expect(
    await f.run("jira.edit", { issueKey: "SYN-1", fields: { summary: "Approved" } }),
  ).toMatchObject({ ok: false, reason: "effect-denied" });
  expect(f.http.mock.calls.map(([request]) => request.method)).toEqual(["GET"]);
});
it("does not access Jira after cancellation", async () => {
  const f = fixture();
  f.controller.abort();
  expect(await f.run("jira.comment", { issueKey: "SYN-1", body: "Synthetic" })).toMatchObject({
    ok: false,
    reason: "cancelled",
  });
  expect(f.http).not.toHaveBeenCalled();
});
it("does not route Data Center writes into a Cloud connection", async () => {
  const f = fixture();
  expect(
    (
      await executeJiraManagedMutation(
        "jira.comment",
        { issueKey: "SYN-1", body: "Synthetic" },
        {
          invocationId: "synthetic",
          correlationId: "synthetic",
          signal: f.controller.signal,
          beforeEffect: f.beforeEffect,
        },
        { deployment: "cloud", baseUrl: "https://jira.example.invalid", http: f.http },
      )
    ).ok,
  ).toBe(false);
  expect(f.http).not.toHaveBeenCalled();
});
it("does not confirm a created comment without a returned comment identity", async () => {
  const f = fixture();
  f.http.mockResolvedValueOnce(response({}, 201));
  expect(await f.run("jira.comment", { issueKey: "SYN-1", body: "Synthetic" })).toEqual({
    ok: false,
    reason: "malformed-payload",
  });
  expect(f.http).toHaveBeenCalledOnce();
});
it("refuses contradictory duplicate assignment identities before PUT", async () => {
  const f = fixture();
  f.http.mockResolvedValueOnce(
    response([
      { name: "synthetic-user", active: true },
      { name: "synthetic-user", active: false },
    ]),
  );
  expect(
    await f.run("jira.assign", { issueKey: "SYN-1", assigneeName: "synthetic-user" }),
  ).toMatchObject({
    ok: false,
    reason: "field-validation",
    detail: { fieldId: "assigneeName", validation: "invalid-field" },
  });
  expect(f.http.mock.calls.map(([request]) => request.method)).toEqual(["GET"]);
});

const CONFIRMED_OPERATIONS: [JiraMutationOperation, CatalogJsonObject][] = [
  [
    "jira.create",
    {
      projectId: "10000",
      issueTypeId: "10001",
      fields: { summary: "Synthetic", customfield_10000: "Required" },
    },
  ],
  ["jira.edit", { issueKey: "SYN-1", fields: { summary: "Synthetic" } }],
  ["jira.assign", { issueKey: "SYN-1", assigneeName: "synthetic-user" }],
  ["jira.comment", { issueKey: "SYN-1", body: "Synthetic" }],
  [
    "jira.transition",
    { issueKey: "SYN-1", transitionId: "31", fields: { customfield_10000: "Required" } },
  ],
];
it.each(CONFIRMED_OPERATIONS)(
  "does not confirm %s when the acknowledged mutation cannot be read back",
  async (operation, args) => {
    const f = fixture();
    const original = f.http.getMockImplementation();
    if (original === undefined) throw new Error("Expected fixture");
    const readbackPath =
      operation === "jira.comment"
        ? "/context/rest/api/2/issue/SYN-1/comment/10002"
        : "/context/rest/api/2/issue/SYN-1";
    const ackStatus = operation === "jira.create" || operation === "jira.comment" ? 201 : 204;
    let acknowledged = false;
    const deniedReadbacks: AtlassianHttpBodyResult[] = [];
    f.http.mockImplementation(async (request) => {
      const path = new URL(request.url).pathname;
      if (acknowledged && request.method === "GET" && path === readbackPath) {
        const denied = response({}, 403);
        deniedReadbacks.push(denied);
        return denied;
      }
      const result = await original(request);
      if (request.method !== "GET" && result.kind === "response" && result.status === ackStatus)
        acknowledged = true;
      return result;
    });
    expect(await f.run(operation, args)).toEqual({
      ok: false,
      reason: "permission-denied",
      // Issue observations use dispatchFailure's domain projection; comments retain HTTP facts.
      ...(operation === "jira.comment"
        ? { httpStatus: 403, receipt: { issueKey: "SYN-1", commentId: "10002" } }
        : {}),
    });
    expect(acknowledged).toBe(true);
    expect(deniedReadbacks).toMatchObject([{ kind: "response", status: 403 }]);
    expect(f.http.mock.calls.filter(([request]) => request.method !== "GET")).toHaveLength(1);
  },
);
it.each(CONFIRMED_OPERATIONS)(
  "does not confirm %s when independent state contradicts the acknowledged action",
  async (operation, args) => {
    const f = fixture();
    const original = f.http.getMockImplementation();
    if (original === undefined) throw new Error("Expected fixture");
    f.http.mockImplementation((request) => {
      const path = new URL(request.url).pathname;
      const afterWrite = f.http.mock.calls.some(([call]) => call.method !== "GET");
      if (afterWrite && request.method === "GET" && path.endsWith("/comment/10002"))
        return Promise.resolve(response({ id: "10002", body: "Changed by another actor" }));
      if (afterWrite && request.method === "GET" && path.endsWith("/issue/SYN-1"))
        return Promise.resolve(
          response({
            id: "10001",
            key: "SYN-1",
            fields: {
              summary: "Changed by another actor",
              assignee: { name: "another-user" },
              status: { id: "1" },
              customfield_10000: "Other",
            },
          }),
        );
      return original(request);
    });
    expect(await f.run(operation, args)).toEqual({
      ok: false,
      reason: "conflict",
      ...(operation === "jira.comment"
        ? { receipt: { issueKey: "SYN-1", commentId: "10002" } }
        : {}),
    });
    expect(f.http.mock.calls.filter(([request]) => request.method !== "GET")).toHaveLength(1);
  },
);
it("writes nothing and claims no effect when the summary already holds", async () => {
  const f = fixture();
  expect(await f.run("jira.edit", { issueKey: "SYN-1", fields: { summary: "Original" } })).toEqual(
    ALREADY_HELD,
  );
  expect(f.http.mock.calls.filter(([request]) => request.method !== "GET")).toHaveLength(0);
});
it("writes nothing and claims no effect when the assignee already holds", async () => {
  const f = fixture();
  f.http.mockResolvedValueOnce(response([{ name: "previous-user", active: true }]));
  expect(await f.run("jira.assign", { issueKey: "SYN-1", assigneeName: "previous-user" })).toEqual(
    ALREADY_HELD,
  );
  expect(f.http.mock.calls.filter(([request]) => request.method !== "GET")).toHaveLength(0);
});
it("still writes when only part of an edit already holds", async () => {
  const f = fixture();
  await f.run("jira.edit", {
    issueKey: "SYN-1",
    fields: { summary: "Original" },
    updates: [{ fieldId: "labels", operation: "add", value: "triage" }],
  });
  expect(f.http.mock.calls.filter(([request]) => request.method === "PUT")).toHaveLength(1);
});
describe("a move to the status the issue already has", () => {
  /** Offers transition 31 back into status 1, the status the synthetic issue is in. */
  function selfTransition(
    fields: Readonly<Record<string, unknown>>,
    refuseWrite = false,
  ): ReturnType<typeof fixture> {
    const f = fixture();
    const original = f.http.getMockImplementation();
    if (original === undefined) throw new Error("Expected fixture");
    f.http.mockImplementation(async (request) => {
      const transitions = new URL(request.url).pathname.endsWith("/transitions");
      if (transitions && request.method === "GET")
        return response({ transitions: [{ id: "31", to: { id: "1" }, fields }] });
      if (transitions && refuseWrite) return response({}, 503);
      const result = await original(request);
      // The shared fixture moves every transition to status 3; this one leads back to status 1.
      if (transitions)
        await original({
          ...request,
          method: "PUT",
          url: request.url.replace("/transitions", ""),
          bodyJson: JSON.stringify({ fields: { status: { id: "1" } }, update: {} }),
        });
      return result;
    });
    return f;
  }
  const SELF = { issueKey: "SYN-1", transitionId: "31" };
  const SUMMARY = { summary: field("summary", "string") };
  function sent(f: ReturnType<typeof fixture>): readonly string[] {
    return f.http.mock.calls.map(([request]) => request.method).filter((name) => name !== "GET");
  }

  it.each([{}, { fields: {} }, { fields: {}, updates: [] }])(
    "writes nothing and says it already holds when no field goes with it (%j)",
    async (extra) => {
      const f = selfTransition({});
      expect(await f.run("jira.transition", { ...SELF, ...extra })).toEqual(ALREADY_HELD);
      expect(sent(f)).toEqual([]);
    },
  );
  // Why a bare loop transition is not sent (ADR-0128): once the issue is in the target status, a
  // global transition offered again reads exactly like a loop, and sending it would repeat its effects.
  it("does not send a move again that already reached its status", async () => {
    const f = fixture();
    const original = f.http.getMockImplementation();
    if (original === undefined) throw new Error("Expected fixture");
    f.http.mockImplementation((request) =>
      request.method === "GET" && new URL(request.url).pathname.endsWith("/transitions")
        ? Promise.resolve(response({ transitions: [{ id: "31", to: { id: "3" }, fields: {} }] }))
        : original(request),
    );
    expect(await f.run("jira.transition", SELF)).toEqual({ ok: true, receipt: SELF });
    expect(await f.run("jira.transition", SELF)).toEqual(ALREADY_HELD);
    expect(sent(f)).toEqual(["POST"]);
  });
  it.each([
    ["a new value", { customfield_10000: "Required" }, { customfield_10000: REQUIRED_CUSTOM }, {}],
    ["a value the issue already holds", { summary: "Original" }, SUMMARY, {}],
    [
      "a label update",
      {},
      { labels: LABEL_FIELD },
      { updates: [{ fieldId: "labels", operation: "add", value: "triage" }] },
    ],
  ] as const)(
    "confirms Jira's acceptance when %s goes with it",
    async (_, fields, screen, extra) => {
      const f = selfTransition(screen);
      expect(await f.run("jira.transition", { ...SELF, fields, ...extra })).toEqual({
        ok: true,
        receipt: SELF,
      });
      expect(sent(f)).toEqual(["POST"]);
    },
  );
  it("never takes the matching state for success when Jira did not accept the move", async () => {
    const f = selfTransition(SUMMARY, true);
    expect(
      await f.run("jira.transition", { ...SELF, fields: { summary: "Original" } }),
    ).toMatchObject({ ok: false, reason: "unavailable" });
    expect(sent(f)).toEqual(["POST"]);
  });
});
it("does not repeat an acknowledged edit when authority is lost before readback", async () => {
  const f = fixture();
  f.beforeEffect
    .mockReturnValueOnce(true)
    .mockReturnValueOnce(true)
    .mockReturnValueOnce(true)
    .mockReturnValue(false);
  expect(
    await f.run("jira.edit", { issueKey: "SYN-1", fields: { summary: "Changed" } }),
  ).toMatchObject({
    ok: false,
    reason: "effect-denied",
  });
  expect(f.http.mock.calls.map(([request]) => request.method)).toEqual(["GET", "GET", "PUT"]);
});
it("refuses an edit before PUT when its prior issue state cannot be read", async () => {
  const f = fixture();
  const original = f.http.getMockImplementation();
  if (original === undefined) throw new Error("Expected fixture");
  f.http.mockImplementation((request) =>
    new URL(request.url).pathname.endsWith("/issue/SYN-1")
      ? Promise.resolve(response({}, 403))
      : original(request),
  );
  expect((await f.run("jira.edit", { issueKey: "SYN-1", fields: { summary: "Changed" } })).ok).toBe(
    false,
  );
  expect(f.http.mock.calls.every(([request]) => request.method === "GET")).toBe(true);
});
it.each(["jira.create", "jira.comment"] as const)(
  "requires the created %s identity as well as matching content",
  async (operation) => {
    const f = fixture();
    const original = f.http.getMockImplementation();
    if (original === undefined) throw new Error("Expected fixture");
    f.http.mockImplementation(async (request) => {
      const result = await original(request);
      const path = new URL(request.url).pathname;
      if (
        request.method !== "GET" ||
        (!path.endsWith("/issue/SYN-1") && !path.endsWith("/comment/10002")) ||
        result.kind !== "response"
      )
        return result;
      const body = JSON.parse(result.bodyText) as Record<string, unknown>;
      return response({ ...body, id: "different-resource" });
    });
    const args: CatalogJsonObject =
      operation === "jira.create"
        ? {
            projectId: "10000",
            issueTypeId: "10001",
            fields: { summary: "Synthetic", customfield_10000: "Required" },
          }
        : { issueKey: "SYN-1", body: "Synthetic" };
    expect(await f.run(operation, args)).toEqual({
      ok: false,
      reason: "conflict",
      ...(operation === "jira.comment"
        ? { receipt: { issueKey: "SYN-1", commentId: "10002" } }
        : {}),
    });
    expect(f.http.mock.calls.filter(([request]) => request.method !== "GET")).toHaveLength(1);
  },
);
it("forwards an opaque plugin value and returns Jira's field error when it refuses it (#4176)", async () => {
  const f = fixture();
  f.http.mockResolvedValueOnce(
    response({
      values: [
        ...FIELDS,
        {
          ...field("customfield_10105", "array"),
          schema: { type: "array", items: "string", custom: "vendor.agile:sprint" },
        },
      ],
      startAt: 0,
      maxResults: 100,
      isLast: true,
      total: FIELDS.length + 1,
    }),
  );
  f.http.mockResolvedValueOnce(
    response({ id: "10000", key: "SYN", issueTypes: FIXTURE_PROJECT_ISSUE_TYPES }),
  );
  f.http.mockResolvedValueOnce(response({ id: "10001", name: "Task" }));
  f.http.mockResolvedValueOnce({
    kind: "response",
    status: 400,
    bodyText: JSON.stringify({ errorMessages: [], errors: { customfield_10105: "Sprint id" } }),
    bodyBytes: 64,
    truncated: false,
  });
  expect(
    await f.run("jira.create", {
      projectId: "10000",
      issueTypeId: "10001",
      fields: { summary: "Synthetic", customfield_10000: "Required", customfield_10105: "S1" },
    }),
  ).toEqual({
    ok: false,
    reason: "field-validation",
    // The request's metadata names the field a person would recognise.
    detail: {
      fromJira: true,
      fieldErrors: [
        { fieldId: "customfield_10105", fieldName: "customfield_10105", message: "Sprint id" },
      ],
    },
  });
  const dispatched = f.http.mock.calls.find(([request]) => request.method === "POST")?.[0];
  expect(JSON.parse(dispatched?.bodyJson ?? "null")).toMatchObject({
    fields: { customfield_10105: "S1" },
  });
});

function writes(f: ReturnType<typeof fixture>): { method: string; path: string; body: unknown }[] {
  return f.http.mock.calls
    .filter(([request]) => request.method !== "GET")
    .map(([request]) => ({
      method: request.method,
      path: new URL(request.url).pathname.replace(/^.*\/rest\/api\/2\//u, ""),
      body: JSON.parse(request.bodyJson ?? "null") as unknown,
    }));
}
it("sends one issuelinks operation on the edit and each further link as its own call (#4176)", async () => {
  const f = fixture();
  expect(
    await f.run("jira.edit", {
      issueKey: "SYN-1",
      links: [
        { type: "Blocks", direction: "outward", issueKey: "SYN-2" },
        { type: "blocks", direction: "outward", issueKey: "syn-2" },
        { type: "Relates", direction: "inward", issueKey: "SYN-3" },
        { type: "Relates", direction: "outward", issueKey: "SYN-4" },
      ],
    }),
  ).toEqual({
    ok: true,
    receipt: { issueKey: "SYN-1" },
    links: { requested: 3, created: 3, missing: [], unconfirmed: false },
  });
  expect(writes(f)).toEqual([
    {
      method: "PUT",
      path: "issue/SYN-1",
      body: {
        fields: {},
        update: {
          issuelinks: [{ add: { type: { name: "blocks" }, outwardIssue: { key: "syn-2" } } }],
        },
      },
    },
    {
      method: "POST",
      path: "issueLink",
      body: {
        type: { name: "Relates" },
        inwardIssue: { key: "SYN-3" },
        outwardIssue: { key: "SYN-1" },
      },
    },
    {
      method: "POST",
      path: "issueLink",
      body: {
        type: { name: "Relates" },
        inwardIssue: { key: "SYN-1" },
        outwardIssue: { key: "SYN-4" },
      },
    },
  ]);
});
it("never sends two issuelinks operations in one request, as real Jira refuses them (#4176)", async () => {
  const f = fixture();
  await f.run("jira.edit", {
    issueKey: "SYN-1",
    fields: { summary: "Changed" },
    links: Array.from({ length: 6 }, (_, index) => ({
      type: "Relates",
      direction: "outward",
      issueKey: `SYN-${String(index + 2)}`,
    })),
  });
  const operations = writes(f).map(
    ({ body }) => (body as { update?: { issuelinks?: unknown[] } }).update?.issuelinks?.length ?? 0,
  );
  expect(Math.max(...operations)).toBe(1);
  expect(writes(f).filter(({ path }) => path === "issueLink")).toHaveLength(5);
});
it("reports an edit whose third link failed as a partial effect, never as success (#4176)", async () => {
  const f = fixture();
  const dispatch = f.http.getMockImplementation();
  let linkCalls = 0;
  f.http.mockImplementation((request) => {
    if (request.url.endsWith("/issueLink") && ++linkCalls === 2)
      return Promise.resolve(
        response({ errorMessages: ["Issue Does Not Exist"], errors: {} }, 404),
      );
    return dispatch?.(request) ?? Promise.resolve(response({}, 404));
  });
  const result = await f.run("jira.edit", {
    issueKey: "SYN-1",
    links: [1, 2, 3, 4, 5].map((n) => ({
      type: "Relates",
      direction: "outward" as const,
      issueKey: `SYN-${String(n + 1)}`,
    })),
  });
  expect(result).toMatchObject({
    ok: false,
    reason: "not-found",
    receipt: { issueKey: "SYN-1" },
    links: { requested: 5, created: 2, unconfirmed: false },
  });
  expect(result.ok ? [] : result.links?.missing.map(({ issueKey }) => issueKey)).toEqual([
    "SYN-4",
    "SYN-5",
    "SYN-6",
  ]);
  // The failing call is not repeated and the links after it are not tried.
  expect(writes(f).filter(({ path }) => path === "issueLink")).toHaveLength(2);
});
it("keeps a lost link answer unconfirmed when the issue cannot be read back (#4176)", async () => {
  const f = fixture();
  const dispatch = f.http.getMockImplementation();
  let lost = false;
  f.http.mockImplementation((request) => {
    if (request.url.endsWith("/issueLink")) {
      lost = true;
      return Promise.resolve({ kind: "timeout" });
    }
    if (lost && request.method === "GET" && request.url.includes("fields=issuelinks"))
      return Promise.resolve({ kind: "network-error" });
    return dispatch?.(request) ?? Promise.resolve(response({}, 404));
  });
  expect(
    await f.run("jira.edit", {
      issueKey: "SYN-1",
      links: [
        { type: "Relates", direction: "outward", issueKey: "SYN-2" },
        { type: "Relates", direction: "outward", issueKey: "SYN-3" },
      ],
    }),
  ).toMatchObject({
    ok: false,
    receipt: { issueKey: "SYN-1" },
    links: {
      requested: 2,
      created: 1,
      unconfirmed: true,
      missing: [{ type: "Relates", direction: "outward", issueKey: "SYN-3" }],
    },
  });
  expect(writes(f).filter(({ path }) => path === "issueLink")).toHaveLength(1);
});
describe("an edit the issue verifiably already holds", () => {
  const opaque = {
    id: "customfield_10105",
    name: "Sprint",
    required: false,
    hasDefaultValue: false,
    kind: "opaque",
    richText: false,
    operations: ["set"],
  } as const;
  const held = (requested: CatalogJsonObject, current: Record<string, unknown>): boolean =>
    jiraEditAlreadyHeld([opaque], { ok: true, fields: requested, update: {} }, current);

  it("accepts an identical opaque value", () => {
    expect(held({ customfield_10105: 7 }, { customfield_10105: 7 })).toBe(true);
  });
  it.each([
    ["a value Jira may have reshaped", { customfield_10105: [{ id: 7, state: "active" }] }],
    ["a different value", { customfield_10105: 8 }],
    ["a field the read did not return", {}],
  ])("does not accept %s", (_label, current) => {
    expect(held({ customfield_10105: 7 }, current)).toBe(false);
  });
  it("does not accept a request that asks for nothing", () => {
    expect(held({}, {})).toBe(false);
  });
  it("does not accept a field it has no metadata for", () => {
    expect(held({ customfield_1: 7 }, { customfield_1: 7 })).toBe(false);
  });
});
it("writes nothing when every requested link is already on the issue", async () => {
  const f = fixture();
  const dispatch = f.http.getMockImplementation();
  f.http.mockImplementation((request) => {
    if (request.method === "GET" && request.url.includes("/issue/SYN-1?"))
      return Promise.resolve(
        response({
          id: "10001",
          key: "SYN-1",
          fields: {
            issuelinks: [{ id: "1", type: { name: "Relates" }, outwardIssue: { key: "SYN-2" } }],
          },
        }),
      );
    return dispatch?.(request) ?? Promise.resolve(response({}, 404));
  });
  expect(
    await f.run("jira.edit", {
      issueKey: "SYN-1",
      links: [{ type: "Relates", direction: "outward", issueKey: "SYN-2" }],
    }),
  ).toEqual(ALREADY_HELD);
  expect(writes(f)).toEqual([]);
});
it("does not write a link the issue already has (#4176)", async () => {
  const f = fixture();
  const dispatch = f.http.getMockImplementation();
  f.http.mockImplementation((request) => {
    if (request.method === "GET" && request.url.includes("/issue/SYN-1?"))
      return Promise.resolve(
        response({
          id: "10001",
          key: "SYN-1",
          fields: {
            summary: "Original",
            issuelinks: [{ id: "1", type: { name: "Relates" }, outwardIssue: { key: "SYN-2" } }],
          },
        }),
      );
    return dispatch?.(request) ?? Promise.resolve(response({}, 404));
  });
  await f.run("jira.edit", {
    issueKey: "SYN-1",
    links: [
      { type: "Relates", direction: "outward", issueKey: "SYN-2" },
      { type: "Relates", direction: "outward", issueKey: "SYN-3" },
    ],
  });
  expect(writes(f)).toEqual([
    {
      method: "PUT",
      path: "issue/SYN-1",
      body: {
        fields: {},
        update: {
          issuelinks: [{ add: { type: { name: "Relates" }, outwardIssue: { key: "SYN-3" } } }],
        },
      },
    },
  ]);
});
// #4176 lab (S05): a model that names the reporter by user name must not be refused for the shape.
it("sends a bare reporter name to Jira as the user reference the deployment expects", async () => {
  const f = fixture();
  f.http.mockResolvedValueOnce(
    response({
      values: [...FIELDS, field("reporter", "user")],
      startAt: 0,
      maxResults: 100,
      isLast: true,
      total: FIELDS.length + 1,
    }),
  );
  expect(
    await f.run("jira.create", {
      projectId: "10000",
      issueTypeId: "10001",
      fields: { summary: "Synthetic", customfield_10000: "Required", reporter: "keiko-admin" },
    }),
  ).toMatchObject({ ok: true, receipt: { issueKey: "SYN-1" } });
  const dispatched = f.http.mock.calls.find(([request]) => request.method === "POST")?.[0];
  expect(JSON.parse(dispatched?.bodyJson ?? "null")).toMatchObject({
    fields: { reporter: { name: "keiko-admin" } },
  });
});
// #4176 lab (S17): Jira assigns the caller as reporter, so a create without one is not refused.
it("creates without the reporter that create metadata lists as required, and sends none", async () => {
  const f = fixture();
  f.http.mockResolvedValueOnce(
    response({
      values: [...FIELDS, field("reporter", "user", true)],
      startAt: 0,
      maxResults: 100,
      isLast: true,
      total: FIELDS.length + 1,
    }),
  );
  expect(
    await f.run("jira.create", {
      projectId: "10000",
      issueTypeId: "10001",
      fields: { summary: "Synthetic", customfield_10000: "Required" },
    }),
  ).toMatchObject({ ok: true, receipt: { issueKey: "SYN-1" } });
  const dispatched = f.http.mock.calls.find(([request]) => request.method === "POST")?.[0];
  expect(JSON.parse(dispatched?.bodyJson ?? "null")).toMatchObject({
    fields: { summary: "Synthetic" },
  });
  expect(dispatched?.bodyJson).not.toContain("reporter");
});
it("still refuses a create that omits another required field or supplies an invalid reporter", async () => {
  const f = fixture();
  const metadata = (): ReturnType<typeof response> =>
    response({
      values: [...FIELDS, field("reporter", "user", true)],
      startAt: 0,
      maxResults: 100,
      isLast: true,
      total: FIELDS.length + 1,
    });
  f.http.mockResolvedValueOnce(metadata());
  expect(
    await f.run("jira.create", {
      projectId: "10000",
      issueTypeId: "10001",
      fields: { summary: "Synthetic" },
    }),
  ).toMatchObject({
    ok: false,
    reason: "field-validation",
    detail: { validation: "required-field", fieldId: "customfield_10000" },
  });
  f.http.mockResolvedValueOnce(metadata());
  expect(
    await f.run("jira.create", {
      projectId: "10000",
      issueTypeId: "10001",
      fields: { summary: "Synthetic", customfield_10000: "Required", reporter: "x".repeat(257) },
    }),
  ).toMatchObject({ ok: false, detail: { validation: "invalid-field", fieldId: "reporter" } });
  expect(f.http.mock.calls.every(([request]) => request.method === "GET")).toBe(true);
});
it("creates an issue with links when create metadata offers them (#4176)", async () => {
  const f = fixture();
  f.http.mockResolvedValueOnce(
    response({
      values: [...FIELDS, LINKS_FIELD],
      startAt: 0,
      maxResults: 100,
      isLast: true,
      total: FIELDS.length + 1,
    }),
  );
  expect(
    await f.run("jira.create", {
      projectId: "10000",
      issueTypeId: "10001",
      fields: { summary: "Synthetic", customfield_10000: "Required" },
      links: [{ type: "Relates", direction: "outward", issueKey: "SYN-9" }],
    }),
  ).toMatchObject({ ok: true, receipt: { issueKey: "SYN-1" } });
  const dispatched = f.http.mock.calls.find(([request]) => request.method === "POST")?.[0];
  expect(JSON.parse(dispatched?.bodyJson ?? "null")).toMatchObject({
    update: {
      issuelinks: [{ add: { type: { name: "Relates" }, outwardIssue: { key: "SYN-9" } } }],
    },
  });
});
function createWithLinksMetadata(f: ReturnType<typeof fixture>): void {
  f.http.mockResolvedValueOnce(
    response({
      values: [...FIELDS, LINKS_FIELD],
      startAt: 0,
      maxResults: 100,
      isLast: true,
      total: FIELDS.length + 1,
    }),
  );
}
const THREE_LINKS = ["SYN-7", "SYN-8", "SYN-9"].map((issueKey) => ({
  type: "Relates",
  direction: "outward" as const,
  issueKey,
}));
const CREATE_WITH_LINKS = {
  projectId: "10000",
  issueTypeId: "10001",
  fields: { summary: "Synthetic", customfield_10000: "Required" },
  links: THREE_LINKS,
};
it("creates an issue with its first link and adds every further link separately (#4176)", async () => {
  const f = fixture();
  createWithLinksMetadata(f);
  expect(await f.run("jira.create", CREATE_WITH_LINKS)).toMatchObject({
    ok: true,
    receipt: { issueKey: "SYN-1", issueId: "10001" },
    links: { requested: 3, created: 3, missing: [], unconfirmed: false },
  });
  expect(writes(f).map(({ method, path }) => `${method} ${path}`)).toEqual([
    "POST issue",
    "POST issueLink",
    "POST issueLink",
  ]);
  expect(writes(f)[0]?.body).toMatchObject({
    update: {
      issuelinks: [{ add: { type: { name: "Relates" }, outwardIssue: { key: "SYN-7" } } }],
    },
  });
  expect(writes(f)[2]?.body).toEqual({
    type: { name: "Relates" },
    inwardIssue: { key: "SYN-1" },
    outwardIssue: { key: "SYN-9" },
  });
});
it("says the issue exists and which links are missing when a create's link fails (#4176)", async () => {
  const f = fixture();
  const dispatch = f.http.getMockImplementation();
  createWithLinksMetadata(f);
  f.http.mockImplementation((request) =>
    request.url.endsWith("/issueLink")
      ? Promise.resolve(response({ errorMessages: ["No permission"], errors: {} }, 403))
      : (dispatch?.(request) ?? Promise.resolve(response({}, 404))),
  );
  const result = await f.run("jira.create", CREATE_WITH_LINKS);
  expect(result).toMatchObject({
    ok: false,
    reason: "permission-denied",
    receipt: { issueKey: "SYN-1", issueId: "10001" },
    links: {
      requested: 3,
      created: 1,
      unconfirmed: false,
      missing: [
        { type: "Relates", direction: "outward", issueKey: "SYN-8" },
        { type: "Relates", direction: "outward", issueKey: "SYN-9" },
      ],
    },
  });
  // The issue is created once: neither the failed link nor the create is ever sent again.
  expect(writes(f).map(({ path }) => path)).toEqual(["issue", "issueLink"]);
});
const RELATES_SYN_9 = { type: "Relates", direction: "outward", issueKey: "SYN-9" };
/** The default Jira edit screen has no Linked Issues field; `linkAnswer` answers the link call. */
function editScreenWithoutLinks(
  f: ReturnType<typeof fixture>,
  linkAnswer?: Awaited<ReturnType<AtlassianHttpBodyPort>>,
): void {
  const dispatch = f.http.getMockImplementation();
  f.http.mockImplementation((request) => {
    if (request.url.endsWith("/editmeta"))
      return Promise.resolve(response({ fields: { summary: field("summary", "string") } }));
    if (linkAnswer !== undefined && request.url.endsWith("/issueLink"))
      return Promise.resolve(linkAnswer);
    return dispatch?.(request) ?? Promise.resolve(response({}, 404));
  });
}
it("sends no empty edit and uses Jira's link action where the edit screen has no links (#4176)", async () => {
  const f = fixture();
  editScreenWithoutLinks(f);
  const result = await f.run("jira.edit", { issueKey: "SYN-1", links: [RELATES_SYN_9] });
  expect(result).toMatchObject({ ok: true, links: { requested: 1, created: 1, missing: [] } });
  expect(writes(f).map(({ method, path }) => `${method} ${path}`)).toEqual(["POST issueLink"]);
  expect(writes(f)[0]?.body).toEqual({
    type: { name: "Relates" },
    inwardIssue: { key: "SYN-1" },
    outwardIssue: { key: "SYN-9" },
  });
});
it("still sends the fields of an edit whose link takes Jira's link action (#4176)", async () => {
  const f = fixture();
  editScreenWithoutLinks(f);
  await f.run("jira.edit", {
    issueKey: "SYN-1",
    fields: { summary: "Changed" },
    links: [RELATES_SYN_9],
  });
  expect(writes(f).map(({ method, path }) => `${method} ${path}`)).toEqual([
    "PUT issue/SYN-1",
    "POST issueLink",
  ]);
});
it("keeps a link-only edit a plain refusal when Jira refuses the link (#4176)", async () => {
  const f = fixture();
  editScreenWithoutLinks(f, response({ errorMessages: ["No permission"], errors: {} }, 403));
  const result = await f.run("jira.edit", { issueKey: "SYN-1", links: [RELATES_SYN_9] });
  expect(result).toMatchObject({ ok: false, reason: "permission-denied" });
  expect(result).not.toHaveProperty("receipt");
  expect(result).not.toHaveProperty("links");
});
it("keeps a link-only edit open when Jira's answer to the link was lost (#4176)", async () => {
  const f = fixture();
  editScreenWithoutLinks(f, response({}, 503));
  const result = await f.run("jira.edit", { issueKey: "SYN-1", links: [RELATES_SYN_9] });
  expect(result).toMatchObject({
    ok: false,
    reason: "unavailable",
    receipt: { issueKey: "SYN-1" },
    links: { missing: [RELATES_SYN_9] },
  });
});
it("links through Jira's link action where the create screen does not offer links (#4176)", async () => {
  const f = fixture();
  await f.run("jira.create", {
    projectId: "10000",
    issueTypeId: "10001",
    fields: { summary: "Synthetic", customfield_10000: "Required" },
    links: [{ type: "Relates", direction: "outward", issueKey: "SYN-9" }],
  });
  const [create, link] = writes(f);
  expect(create?.path).toBe("issue");
  expect(create?.body).not.toHaveProperty("update.issuelinks");
  expect(link?.path).toBe("issueLink");
});
it.each([
  [{ type: "Blocks", direction: "sideways", issueKey: "SYN-2" }],
  [{ type: "Blocks", direction: "outward", issueKey: "not a key" }],
  [{ type: "Blocks\n", direction: "outward", issueKey: "SYN-2" }],
  [{ type: "Blocks", direction: "outward", issueKey: "SYN-2", extra: true }],
  Array.from({ length: 21 }, (_, index) => ({
    type: "Relates",
    direction: "outward",
    issueKey: `SYN-${String(index + 2)}`,
  })),
])("refuses malformed links without contacting Jira (#4176)", async (...links) => {
  const f = fixture();
  expect(await f.run("jira.edit", { issueKey: "SYN-1", links })).toMatchObject({
    ok: false,
    reason: "field-validation",
  });
  expect(f.http).not.toHaveBeenCalled();
});
it.each([
  ["jira.create", { projectId: "10000", issueTypeId: "10001", fields: { summary: "S" } }],
  ["jira.edit", { issueKey: "SYN-1", fields: { summary: "S" } }],
] as const)(
  "refuses requirementIds on %s when the consumer supplies no trace resolver (review)",
  async (operation, args) => {
    const f = fixture();
    expect(await f.run(operation, { ...args, requirementIds: ["UNKNOWN-999"] })).toMatchObject({
      ok: false,
      reason: "field-validation",
      detail: { fieldId: "requirementIds", messages: [expect.stringContaining("requirementIds")] },
    });
    expect(f.http).not.toHaveBeenCalled();
  },
);
it("says where requirementIds belong when they arrive among the fields", async () => {
  const f = fixture();
  expect(
    await f.run("jira.edit", { issueKey: "SYN-1", fields: { requirementIds: ["LH-001"] } }),
  ).toMatchObject({
    ok: false,
    reason: "field-validation",
    detail: {
      fieldId: "requirementIds",
      messages: ["requirementIds goes beside fields, not inside them."],
    },
  });
  expect(f.http.mock.calls.filter(([request]) => request.method !== "GET")).toHaveLength(0);
});
it("still writes an ordinary untraced create without requirementIds (review)", async () => {
  const f = fixture();
  expect(
    await f.run("jira.create", {
      projectId: "10000",
      issueTypeId: "10001",
      fields: { summary: "Synthetic", customfield_10000: "Required" },
    }),
  ).toMatchObject({ ok: true });
});
it("does not confirm an edit whose requested link is missing on readback (#4176)", async () => {
  const f = fixture();
  f.http.mockImplementation((request) => {
    const path = new URL(request.url).pathname;
    if (request.method !== "GET") return Promise.resolve(response(undefined, 204));
    return Promise.resolve(
      fixtureRead(path, { fields: { summary: "Original", issuelinks: [] }, comment: "" }),
    );
  });
  expect(
    await f.run("jira.edit", {
      issueKey: "SYN-1",
      links: [{ type: "Blocks", direction: "outward", issueKey: "SYN-2" }],
    }),
  ).toEqual({
    ok: false,
    reason: "conflict",
    receipt: { issueKey: "SYN-1" },
    links: {
      requested: 1,
      created: 0,
      unconfirmed: false,
      missing: [{ type: "Blocks", direction: "outward", issueKey: "SYN-2" }],
    },
  });
  expect(f.http.mock.calls.filter(([request]) => request.method === "PUT")).toHaveLength(1);
});

// S19 of epic #4173: the draft recognised both epics as existing and said not to create them again;
// Gemma then created both with jira.create. A create that repeats an issue a Keiko draft created
// (same project, type and summary, hanging from nothing) is refused and names the existing key.
function twinFixture(found: readonly { key: string; id: string }[]): {
  http: ReturnType<typeof vi.fn<AtlassianHttpBodyPort>>;
  run: (args: CatalogJsonObject) => ReturnType<typeof executeJiraManagedMutation>;
  searches: () => readonly string[];
  created: () => Readonly<Record<string, unknown>>;
} {
  const labels = {
    ...field("labels", "array"),
    operations: ["set", "add", "remove"],
    schema: { type: "array", items: "string", system: "labels" },
  };
  const epicLink = {
    ...field("customfield_10001", "any"),
    schema: { type: "any", custom: "com.pyxis.greenhopper.jira:gh-epic-link" },
  };
  let posted: Readonly<Record<string, unknown>> = {};
  const http = vi.fn<AtlassianHttpBodyPort>((request) => {
    const url = new URL(request.url);
    if (request.method === "POST") {
      posted = (JSON.parse(request.bodyJson ?? "{}") as { fields: Record<string, unknown> }).fields;
      return Promise.resolve(response({ id: "10009", key: "SYN-9" }, 201));
    }
    if (url.pathname.endsWith("/project/10000"))
      return Promise.resolve(response({ id: "10000", key: "SYN" }));
    if (url.pathname.endsWith("/issuetype/10001"))
      return Promise.resolve(response({ id: "10001", name: "Task" }));
    if (url.pathname.includes("createmeta"))
      return Promise.resolve(
        response({
          values: [...FIELDS, labels, epicLink, field("description", "string")],
          start: 0,
          size: 100,
          last: true,
          total: 7,
        }),
      );
    if (url.pathname.endsWith("/search"))
      return Promise.resolve(
        response({
          startAt: 0,
          maxResults: 50,
          total: found.length,
          issues: found.map((issue) => ({
            ...issue,
            fields: { summary: "[LH-019] Nachreichung", description: null },
          })),
        }),
      );
    if (url.pathname.endsWith("/issue/SYN-9"))
      return Promise.resolve(response({ id: "10009", key: "SYN-9", fields: posted }));
    return Promise.resolve(response({}, 404));
  });
  const run = (args: CatalogJsonObject): ReturnType<typeof executeJiraManagedMutation> =>
    executeJiraManagedMutation(
      "jira.create",
      args,
      {
        invocationId: "synthetic",
        correlationId: "synthetic",
        signal: new AbortController().signal,
        beforeEffect: () => true,
      },
      {
        deployment: "data-center",
        baseUrl: "https://jira.example.invalid/context",
        http,
        issueTemplates: () => permissiveJiraTemplates(["SYN"], SYNTHETIC_ISSUE_TYPES),
      },
    );
  const created = (): Readonly<Record<string, unknown>> => posted;
  const searches = (): readonly string[] =>
    http.mock.calls
      .map(([request]) => new URL(request.url))
      .filter((url) => url.pathname.endsWith("/search"))
      .map((url) => url.searchParams.get("jql") ?? "");
  return { http, run, searches, created };
}
const TWIN_CREATE = {
  projectId: "10000",
  issueTypeId: "10001",
  fields: { summary: "[LH-019] Nachreichung", customfield_10000: "Epic", labels: ["anforderung"] },
};

// The card shows `messages` to the person; what the model must do belongs in the result's guidance.
it("refuses a create a Keiko draft already made, naming the existing key (S19 of #4173)", async () => {
  const f = twinFixture([{ key: "SYN-4", id: "10004" }]);
  expect(await f.run(TWIN_CREATE)).toEqual({
    ok: false,
    reason: "conflict",
    receipt: { issueKey: "SYN-4", issueId: "10004" },
    detail: {
      unchanged: true,
      messages: [
        "SYN-4 already exists as this issue: a Keiko draft created it in this project with this type and summary. Nothing was created.",
      ],
    },
  });
  expect(f.searches()).toEqual([
    expect.stringMatching(
      /^project = 10000 AND issuetype = 10001 AND \(labels = "keiko-draft-([0-9a-f]{20})" OR labels = "keiko-draft-v2-\1"\)$/u,
    ),
  ]);
  expect(f.http.mock.calls.some(([request]) => request.method === "POST")).toBe(false);
});

it("keeps the identified candidates when a single create matches two issues", async () => {
  const f = twinFixture([
    { key: "SYN-4", id: "10004" },
    { key: "SYN-5", id: "10005" },
  ]);
  expect(await f.run(TWIN_CREATE)).toMatchObject({
    ok: false,
    reason: "conflict",
    detail: {
      needsPerson: true,
      identityConflict: { issueKeys: ["SYN-4", "SYN-5"], moreCount: 0 },
    },
  });
  expect(f.http.mock.calls.every(([request]) => request.method === "GET")).toBe(true);
});

it("creates when no draft made this issue, carrying the identity a draft of it would find", async () => {
  const f = twinFixture([]);
  expect(await f.run(TWIN_CREATE)).toMatchObject({ ok: true, receipt: { issueKey: "SYN-9" } });
  const [search] = f.searches();
  const identity = /labels = "(keiko-draft-[0-9a-f]{20})"/u.exec(search ?? "")?.[1];
  expect(identity).toBeDefined();
  // S19 of #4173 (Qwen): a later draft of the same epic searches for this label and reconciles.
  expect(f.created().labels).toEqual([
    "anforderung",
    identity,
    identity?.replace("keiko-draft-", "keiko-draft-v2-"),
  ]);
});

it("refuses a create when two issues carry its draft identity, sending nothing", async () => {
  const f = twinFixture([
    { key: "SYN-4", id: "10004" },
    { key: "SYN-5", id: "10005" },
  ]);
  expect(await f.run(TWIN_CREATE)).toMatchObject({ ok: false, reason: "conflict" });
  expect(f.searches()).toHaveLength(1);
  expect(f.http.mock.calls.some(([request]) => request.method === "POST")).toBe(false);
});

it.each([
  ["failed", 400, "field-validation"],
  ["forbidden", 403, "permission-denied"],
  ["server conflict", 409, "conflict"],
  ["malformed", 200, "malformed-payload"],
  ["second page", 400, "field-validation"],
  ["earlier label", 400, "field-validation"],
] as const)(
  "stops a standalone create after a confirmed draft hit and incomplete lookup (%s)",
  async (failure, status, reason) => {
    const f = twinFixture([]);
    const base = f.http.getMockImplementation();
    if (base === undefined) throw new Error("Missing fixture");
    f.http.mockImplementation((request) => {
      const url = new URL(request.url);
      if (!url.pathname.endsWith("/search")) return base(request);
      const label = /labels = "([^"]+)"/u.exec(url.searchParams.get("jql") ?? "")?.[1];
      if (f.searches().length > 1 || label === undefined)
        return Promise.resolve(response({}, status));
      const fields = {
        summary: TWIN_CREATE.fields.summary,
        ...(failure === "earlier label" ? { description: "Topic blue" } : {}),
        labels: [label, label.replace("keiko-draft-", "keiko-draft-v2-")],
      };
      return Promise.resolve(
        response({
          startAt: 0,
          maxResults: 1,
          total: failure === "second page" ? 2 : 1,
          issues: [{ key: "SYN-4", id: "10004", fields }],
        }),
      );
    });
    const args =
      failure === "earlier label"
        ? { ...TWIN_CREATE, fields: { ...TWIN_CREATE.fields, description: "Topic blue" } }
        : TWIN_CREATE;
    const result = await f.run(args);
    expect(f.searches()).toHaveLength(2);
    expect(f.http.mock.calls.filter(([request]) => request.method === "POST")).toHaveLength(0);
    expect(result).toEqual({ ok: false, reason });
  },
);

it("asks about a hand-written issue of the same title, and creates once the person said so", async () => {
  const f = twinFixture([]);
  const base = f.http.getMockImplementation();
  if (base === undefined) throw new Error("Missing fixture");
  f.http.mockImplementation((request) => {
    const query = new URL(request.url).searchParams.get("jql") ?? "";
    if (query === "" || query.includes("labels =")) return base(request);
    const fields = { summary: TWIN_CREATE.fields.summary };
    const issues = [{ key: "SYN-4", id: "10004", fields }];
    return Promise.resolve(response({ startAt: 0, maxResults: 50, total: 1, issues }));
  });
  expect(await f.run(TWIN_CREATE)).toMatchObject({ ok: false, reason: "conflict" });
  expect(f.http.mock.calls.filter(([request]) => request.method === "POST")).toHaveLength(0);
  expect(await f.run({ ...TWIN_CREATE, distinctFrom: ["SYN-4"] })).toMatchObject({ ok: true });
});

it("refuses a create after an unreadable initial identity response", async () => {
  const f = twinFixture([]);
  const base = f.http.getMockImplementation();
  f.http.mockImplementation((request) =>
    new URL(request.url).pathname.endsWith("/search")
      ? Promise.resolve(response([]))
      : (base?.(request) ?? Promise.resolve(response({}, 404))),
  );
  const result = await f.run(TWIN_CREATE);
  expect(f.http.mock.calls.filter(([request]) => request.method === "POST")).toHaveLength(0);
  expect(result).toEqual({ ok: false, reason: "malformed-payload" });
});

it("keeps all 99 supplied labels and the searchable identity", async () => {
  const f = twinFixture([]);
  const labels = Array.from({ length: 99 }, (_, i) => "tag-" + String(i));
  expect(await f.run({ ...TWIN_CREATE, fields: { ...TWIN_CREATE.fields, labels } })).toMatchObject({
    ok: true,
  });
  const marker = /labels = "(keiko-draft-v2-[0-9a-f]{20})"/u.exec(f.searches()[0] ?? "")?.[1];
  expect(marker).toBeDefined();
  expect(f.created().labels).toEqual([...labels, marker]);
});

it.each([false, true])(
  "refuses an initial HTTP error even when the next read loses transport (%s)",
  async (lost) => {
    let calls = 0;
    const f = twinFixture([]);
    const base = f.http.getMockImplementation();
    f.http.mockImplementation((request) =>
      new URL(request.url).pathname.endsWith("/search")
        ? Promise.resolve(
            lost && calls++ > 0 ? { kind: "network-error" as const } : response({}, 500),
          )
        : (base?.(request) ?? Promise.resolve(response({}, 404))),
    );
    expect(await f.run(TWIN_CREATE)).toEqual({ ok: false, reason: "unavailable" });
    expect(f.http.mock.calls.filter(([req]) => req.method === "POST")).toHaveLength(0);
  },
);

it("rejects a compatibility result whose total changes between pages", async () => {
  const f = twinFixture([]);
  const base = f.http.getMockImplementation();
  f.http.mockImplementation((request) => {
    const url = new URL(request.url);
    if (!url.pathname.endsWith("/search") || url.searchParams.get("jql")?.includes("labels ="))
      return base?.(request) ?? Promise.resolve(response({}, 404));
    const startAt = Number(url.searchParams.get("startAt"));
    return Promise.resolve(
      response({
        startAt,
        maxResults: 1,
        total: startAt === 0 ? 2 : 1,
        issues: startAt === 0 ? [{ key: "SYN-4", id: "10004", fields: { summary: "Other" } }] : [],
      }),
    );
  });
  expect(await f.run(TWIN_CREATE)).toEqual({ ok: false, reason: "malformed-payload" });
  expect(f.http.mock.calls.filter(([req]) => req.method === "POST")).toHaveLength(0);
});

it("still creates once when the initial identity read received no response", async () => {
  const f = twinFixture([]);
  const base = f.http.getMockImplementation();
  f.http.mockImplementation((request) =>
    new URL(request.url).pathname.endsWith("/search")
      ? Promise.resolve({ kind: "network-error" as const })
      : (base?.(request) ?? Promise.resolve(response({}, 404))),
  );
  expect(await f.run(TWIN_CREATE)).toMatchObject({ ok: true, receipt: { issueKey: "SYN-9" } });
  expect(f.created().labels).toEqual(["anforderung"]);
});

it.each([
  ["a string", "anforderung"],
  ["a number", 7],
  ["an object", { name: "anforderung" }],
])(
  "refuses malformed labels (%s) instead of replacing them with the identity",
  async (_name, labels) => {
    const f = twinFixture([]);
    expect(
      await f.run({ ...TWIN_CREATE, fields: { ...TWIN_CREATE.fields, labels } }),
    ).toMatchObject({ ok: false, reason: "field-validation" });
    expect(f.http.mock.calls.some(([request]) => request.method === "POST")).toBe(false);
  },
);

it("leaves a create that hangs from an epic link without a draft identity", async () => {
  const f = twinFixture([]);
  await f.run({ ...TWIN_CREATE, fields: { ...TWIN_CREATE.fields, customfield_10001: "SYN-2" } });
  expect(f.created().labels).toEqual(["anforderung"]);
});

it.each([
  ["a parent", { parent: { key: "SYN-2" } }],
  ["an epic link", { customfield_10001: "SYN-2" }],
])("never reconciles a create that hangs from %s", async (_name, extra) => {
  const f = twinFixture([{ key: "SYN-4", id: "10004" }]);
  await f.run({ ...TWIN_CREATE, fields: { ...TWIN_CREATE.fields, ...extra } });
  expect(f.searches()).toEqual([]);
});

// S19 of #4173, Qwen: a requirement id in a text field reads like an issue key, and the re-run
// through jira.create made both epics a second time.
it("recognises a draft's issue although a text field holds a value shaped like a key", async () => {
  const f = twinFixture([{ key: "SYN-4", id: "10004" }]);
  const repeat = await f.run({
    ...TWIN_CREATE,
    fields: { ...TWIN_CREATE.fields, customfield_10000: "LH-019" },
  });
  expect(repeat).toMatchObject({ ok: false, reason: "conflict", receipt: { issueKey: "SYN-4" } });
  expect(f.http.mock.calls.some(([request]) => request.method === "POST")).toBe(false);
});

it("never reconciles a create with links", async () => {
  const f = twinFixture([{ key: "SYN-4", id: "10004" }]);
  await f.run({
    ...TWIN_CREATE,
    links: [{ type: "Relates", direction: "outward", issueKey: "SYN-2" }],
  });
  expect(f.searches()).toEqual([]);
});

it.each([
  ["jira.create-component", { projectIdOrKey: "SYN", name: "New component" }, "component", "20000"],
  ["jira.update-component", { componentId: "20000", name: "New component" }, "component", "20000"],
  ["jira.create-version", { projectId: "10000", name: "New version" }, "version", "30000"],
  ["jira.update-version", { versionId: "30000", name: "New version" }, "version", "30000"],
] as const)(
  "routes %s through one native effect and independent readback",
  async (operation, args, entity, id) => {
    const f = fixture();
    let written = false;
    f.http.mockImplementation((request) => {
      if (request.method !== "GET") written = true;
      const path = new URL(request.url).pathname;
      const body = path.includes("/project/")
        ? { id: "10000", key: "SYN" }
        : { id, project: "SYN", projectId: 10000, name: written ? args.name : "Old name" };
      return Promise.resolve(response(body, request.method === "POST" ? 201 : 200));
    });
    expect(await f.run(operation, args)).toMatchObject({
      ok: true,
      receipt: { [`${entity}Id`]: id },
    });
    const writes = f.http.mock.calls.filter(([request]) => request.method !== "GET");
    expect(writes).toHaveLength(1);
    expect(new URL(writes[0]?.[0].url ?? "").pathname).toBe(
      `/context/rest/api/2/${entity}${operation.startsWith("jira.create-") ? "" : `/${id}`}`,
    );
    expect(f.http.mock.calls.at(-1)?.[0].method).toBe("GET");
    expect(new URL(f.http.mock.calls.at(-1)?.[0].url ?? "").pathname).toBe(
      `/context/rest/api/2/${entity}/${id}`,
    );
  },
);

it("sends only the base-URL string as raw text and every other body, even a string, as JSON", () => {
  expect(nativeRequestBody("settings/baseUrl", "https://jira.example/ctx")).toBe(
    "https://jira.example/ctx",
  );
  expect(nativeRequestBody("comment/7/properties/k", "text")).toBe('"text"');
  expect(nativeRequestBody("readonly-mode", { enabled: true })).toBe('{"enabled":true}');
  expect(nativeRequestBody("x", ["a"])).toBe('["a"]');
});

// #4357 AC3: a field Keiko cannot set is refused with words that hold whether or not it is required.
it("says a field of an unsupported type cannot be set, for an optional and a required one", async () => {
  const f = fixture();
  f.http.mockResolvedValueOnce(
    response({
      values: [
        ...FIELDS,
        {
          ...field("customfield_10002", "string", true),
          schema: {
            type: "string",
            custom: "com.atlassian.jira.plugin.system.customfieldtypes:multicheckboxes",
          },
        },
      ],
      start: 0,
      size: 100,
      last: true,
    }),
  );
  const refused = await f.run("jira.create", {
    projectId: "10000",
    issueTypeId: "10001",
    fields: { summary: "Synthetic", customfield_10000: "Required" },
  });
  expect(refused).toMatchObject({
    ok: false,
    reason: "field-validation",
    detail: {
      validation: "unsupported-field",
      fieldId: "customfield_10002",
      messages: [
        "The field named in fieldId cannot be set through Keiko: leave it out if it is optional. If it is required, tell the user the issue has to be created in Jira. This write was not made.",
      ],
    },
  });
});

// #4357: the name Jira shows comes from the instance's own metadata. The metadata parser admits up to
// 255 characters, more than a detail text takes, so the refusal bounds it instead of tripping a result
// schema later.
it("bounds a field name that is longer than a detail text to the detail bound", async () => {
  const f = fixture();
  f.http.mockResolvedValueOnce(
    response({
      values: [...FIELDS, { ...field("customfield_10001", "string", true), name: "N".repeat(250) }],
      start: 0,
      size: 100,
      last: true,
    }),
  );
  const result = await f.run("jira.create", {
    projectId: "10000",
    issueTypeId: "10001",
    fields: { summary: "Synthetic", customfield_10000: "Required" },
  });
  const name = result.ok
    ? undefined
    : (result.detail as { fieldName?: string } | undefined)?.fieldName;
  expect(name).toBeDefined();
  expect(new TextEncoder().encode(name).length).toBeLessThanOrEqual(200);
  expect(name?.endsWith("…")).toBe(true);
});
