import { describe, expect, it, vi } from "vitest";
import { parseJiraIssueTemplate } from "@oscharko-dev/keiko-contracts/runtime/atlassian-connectors";
import {
  BULK_CREATE_ARGUMENTS as ARGS,
  bulkCreateFixture,
} from "../../../tests/support/jira-bulk-create-fixture.js";
import {
  permissiveJiraTemplates,
  SYNTHETIC_ISSUE_TYPES,
} from "../../../tests/support/jira-test-templates.js";
import { asRecord } from "./atlassian-sync-classify.js";
import { executeJiraBulkCreate, type JiraBulkCreatePorts } from "./jira-managed-bulk-create.js";
import { prepareJiraCreate } from "./jira-managed-mutations.js";
import type { JiraIssueTemplateSource } from "./jira-managed-template-gate.js";

function preparedFixture(
  templates?: JiraIssueTemplateSource,
): ReturnType<typeof bulkCreateFixture> & { readonly ports: JiraBulkCreatePorts } {
  const native = bulkCreateFixture();
  return {
    ...native,
    ports: {
      prepare: (
        args: Parameters<typeof prepareJiraCreate>[1],
        trace: Parameters<typeof prepareJiraCreate>[3],
      ): ReturnType<typeof prepareJiraCreate> =>
        prepareJiraCreate(
          native.request,
          args,
          templates ??
            ((): ReturnType<typeof permissiveJiraTemplates> =>
              permissiveJiraTemplates(["SYN"], SYNTHETIC_ISSUE_TYPES)),
          trace,
        ),
    },
  };
}
describe("bulk reuses the actual individual create admission owner", () => {
  it("prepares native metadata and all fields before the single bulk effect", async () => {
    const native = preparedFixture();
    expect(
      await executeJiraBulkCreate("jira.create-issues", ARGS, native.request, native.ports),
    ).toMatchObject({ ok: false, reason: "unavailable" });
    expect(native.calls.filter((call) => call.path.includes("createmeta"))).toHaveLength(2);
    expect(native.calls.filter((call) => call.method !== "GET").map((call) => call.path)).toEqual([
      "issue/bulk",
    ]);
  });
  it("refuses a missing native required field in a later item before the batch effect", async () => {
    const native = preparedFixture();
    native.controls.requiredCustom = true;
    const issues = [
      { ...ARGS.issues[0], fields: { ...ARGS.issues[0].fields, customfield_10000: "Reviewed" } },
      ARGS.issues[1],
    ];
    expect(
      await executeJiraBulkCreate(
        "jira.create-issues",
        { ...ARGS, issues },
        native.request,
        native.ports,
      ),
    ).toMatchObject({
      ok: false,
      reason: "field-validation",
      detail: { fieldId: "customfield_10000" },
    });
    expect(native.snapshot()).toEqual({ effects: 0 });
  });
  it("applies saved create rules independently to every reviewed issue", async () => {
    const parsed = parseJiraIssueTemplate(
      "---\nkeiko: jira-issue-template\nversion: 1\nproject: SYN\nissueType: Story\nactivateOn: [create]\nsummaryMinLength: 12\n---\n",
    );
    if (!parsed.ok) throw new TypeError("Synthetic rule must parse");
    const native = preparedFixture(() => ({ templates: [parsed.template], unreadable: 0 }));
    const issues = [ARGS.issues[0], { ...ARGS.issues[1], fields: { summary: "Short" } }];
    expect(
      await executeJiraBulkCreate(
        "jira.create-issues",
        { ...ARGS, issues },
        native.request,
        native.ports,
      ),
    ).toMatchObject({ ok: false, reason: "field-validation" });
    expect(native.snapshot()).toEqual({ effects: 0 });
  });
  it("carries the existing description conversion and validated trace into each payload", async () => {
    const native = preparedFixture();
    native.controls.includeLabels = true;
    const report = vi.fn();
    const trace = {
      labels: ["requirement-1"],
      footer: "Start\nRequirement\nEnd",
      footerStart: "Start",
      footerEnd: "End",
      replaceLabelPrefixes: [],
      report,
    };
    const issues = ARGS.issues.map((issue) => ({
      ...issue,
      fields: {
        ...issue.fields,
        description: { format: "markdown", text: "## Context\nReviewed" },
      },
    }));
    await executeJiraBulkCreate(
      "jira.create-issues",
      { ...ARGS, issues, requirementIds: ["REQ-1"] },
      native.request,
      { ...native.ports, trace },
    );
    const values = asRecord(native.submitted())?.issueUpdates;
    expect(Array.isArray(values)).toBe(true);
    if (!Array.isArray(values)) throw new TypeError("Expected native issue updates");
    for (const value of values) {
      const fields = asRecord(asRecord(value)?.fields);
      expect(fields?.description).toContain("h2. Context");
      expect(fields?.description).toContain(trace.footer);
      expect(fields?.labels).toContain("requirement-1");
    }
    expect(report).toHaveBeenCalledTimes(2);
  });
  it("refuses an existing draft twin without a native bulk POST", async () => {
    const native = preparedFixture();
    native.controls.includeLabels = true;
    native.controls.duplicateExists = true;
    expect(
      await executeJiraBulkCreate("jira.create-issues", ARGS, native.request, native.ports),
    ).toMatchObject({
      ok: false,
      reason: "conflict",
      // The card shows this sentence, so it states the fact and never instructs the model.
      detail: { messages: [expect.stringMatching(/ already exists .* Nothing was created\.$/u)] },
    });
    expect(native.snapshot()).toEqual({ effects: 0 });
  });
  it("preserves 99 user labels and a searchable identity in each bulk item", async () => {
    const native = preparedFixture();
    native.controls.includeLabels = true;
    const labels = Array.from({ length: 99 }, (_, i) => "tag-" + String(i));
    const issues = ARGS.issues.map((issue) => ({ ...issue, fields: { ...issue.fields, labels } }));
    await executeJiraBulkCreate(
      "jira.create-issues",
      { ...ARGS, issues },
      native.request,
      native.ports,
    );
    const values = asRecord(native.submitted())?.issueUpdates;
    if (!Array.isArray(values)) throw new TypeError("Expected submitted issues");
    expect(values).toHaveLength(issues.length);
    for (const entry of values)
      expect(asRecord(asRecord(entry)?.fields)?.labels).toEqual([
        ...labels,
        expect.stringMatching(/^keiko-draft-v2-[0-9a-f]{20}$/u),
      ]);
  });

  it("refuses the whole batch when the first identity read returned HTTP 500", async () => {
    const native = preparedFixture();
    native.controls.includeLabels = true;
    const request: typeof native.request = (...args) =>
      args[0].startsWith("search?")
        ? Promise.resolve({ ok: false, reason: "unavailable", httpStatus: 500 })
        : native.request(...args);
    const prepare: JiraBulkCreatePorts["prepare"] = (args, trace) =>
      prepareJiraCreate(
        request,
        args,
        () => permissiveJiraTemplates(["SYN"], SYNTHETIC_ISSUE_TYPES),
        trace,
      );
    expect(
      await executeJiraBulkCreate("jira.create-issues", ARGS, request, { prepare }),
    ).toMatchObject({ ok: false, reason: "unavailable" });
    expect(native.snapshot()).toEqual({ effects: 0 });
  });

  it.each(["permission-denied", "unavailable"] as const)(
    "stops a native bulk create on a failed compatibility query (%s)",
    async (reason) => {
      const native = preparedFixture();
      native.controls.includeLabels = true;
      let searches = 0;
      const request: typeof native.request = vi.fn(
        async (...args: Parameters<typeof native.request>) => {
          if (!args[0].startsWith("search?")) return native.request(...args);
          searches++;
          if (searches > 2) return native.request(...args);
          const query = new URLSearchParams(args[0].slice("search?".length)).get("jql") ?? "";
          const label = /labels = "([^"]+)"/u.exec(query)?.[1];
          if (label === undefined) return { ok: false as const, reason };
          const fields = {
            summary: ARGS.issues[0].fields.summary,
            labels: [label, label.replace("keiko-draft-", "keiko-draft-v2-")],
          };
          return {
            ok: true as const,
            status: 200,
            body: {
              startAt: 0,
              maxResults: 50,
              total: 1,
              issues: [{ id: "10009", key: "SYN-9", fields }],
            },
          };
        },
      );
      const prepare: JiraBulkCreatePorts["prepare"] = (args, trace) =>
        prepareJiraCreate(
          request,
          args,
          () => permissiveJiraTemplates(["SYN"], SYNTHETIC_ISSUE_TYPES),
          trace,
        );
      const result = await executeJiraBulkCreate("jira.create-issues", ARGS, request, { prepare });
      expect(native.snapshot()).toEqual({ effects: 0 });
      expect(searches).toBe(2);
      expect(result).toMatchObject({ ok: false, reason });
    },
  );

  it("preserves inline-only admission and refuses a plan requiring another native effect", async () => {
    const native = preparedFixture();
    native.controls.includeLinks = false;
    const issues = [
      { ...ARGS.issues[0], links: [{ type: "Blocks", direction: "outward", issueKey: "SYN-3" }] },
      ARGS.issues[1],
    ];
    expect(
      await executeJiraBulkCreate(
        "jira.create-issues",
        { ...ARGS, issues },
        native.request,
        native.ports,
      ),
    ).toMatchObject({ ok: false, reason: "field-validation" });
    expect(native.snapshot()).toEqual({ effects: 0 });
  });
});
