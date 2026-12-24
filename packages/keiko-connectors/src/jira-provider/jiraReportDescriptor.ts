import {
  ATLASSIAN_JQL_MAX_CHARS,
  JIRA_FIELD_ID_PATTERN,
  JIRA_REPORT_ID_PATTERN,
  JIRA_REPORT_REQUIREMENT_ID_CHARS_MAX,
  JIRA_REPORT_REQUIREMENT_ID_MAX,
  JIRA_REPORT_RESULT_BYTES_MAX,
  JIRA_REPORT_SECTIONS,
  JIRA_REPORT_STATUSES,
} from "@oscharko-dev/keiko-contracts/runtime/atlassian-connectors";
import type { ManagedMcpToolDeclaration } from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import { createToolDescriptor, createToolRef } from "@oscharko-dev/keiko-tool-catalog";
import { object, text } from "./jiraManagedSchemas.js";
import { JIRA_REPORT_SPRINTS_MAX } from "../jira-report-sprints.js";
import { JIRA_READ_DURATION_MS } from "./jiraReadDuration.js";

const OPEN_OBJECT = { type: "object", required: [], properties: {}, additionalProperties: true };
const FIELD_ID = { ...text(64), pattern: JIRA_FIELD_ID_PATTERN };

const REPORT_INPUT = object({
  projectKey: text(128),
  jql: { type: "string", minLength: 1, maxLength: ATLASSIAN_JQL_MAX_CHARS },
  epicKey: text(128),
  estimateFieldId: FIELD_ID,
  asOf: { type: "string", pattern: "^[0-9]{4}-[0-9]{2}-[0-9]{2}$", maxLength: 10 },
  parentFieldIds: { type: "array", maxItems: 4, items: FIELD_ID },
  requirementsFromPods: { type: "boolean" },
  sprintBoardId: { type: "integer", minimum: 1 },
  sprintCount: { type: "integer", minimum: 1, maximum: JIRA_REPORT_SPRINTS_MAX },
  requirementIds: {
    type: "array",
    maxItems: JIRA_REPORT_REQUIREMENT_ID_MAX,
    items: {
      type: "string",
      maxLength: JIRA_REPORT_REQUIREMENT_ID_CHARS_MAX,
      pattern: `^[A-Za-z0-9][A-Za-z0-9._-]{0,${String(JIRA_REPORT_REQUIREMENT_ID_CHARS_MAX - 1)}}$`,
    },
  },
  reportId: { type: "string", maxLength: 36, pattern: JIRA_REPORT_ID_PATTERN },
  section: { type: "string", enum: JIRA_REPORT_SECTIONS },
  startAt: { type: "integer", minimum: 0, maximum: 10000000 },
  maxResults: { type: "integer", minimum: 1, maximum: 100 },
});

const DESCRIPTION =
  "Deterministic Jira report computed by Keiko over a project's issues: progress, estimates, template compliance (which issues deviate), sprint speed. " +
  "Scope: project, JQL or Epic; counts, work per assignee and epic, requirement coverage, orphans. " +
  "For Markdown/CSV downloads use the exact JQL scope; its report card supplies both exports. Code blocks are not downloads. " +
  "It does not list project configuration (workflow statuses, issue types, fields, components, versions): use jira.discover. " +
  "Sprint speed: sprintBoardId (jira.boards), sprintCount. requirementsFromPods: this Chat's Pod requirements. " +
  "Repeat report.figures' numbers unchanged in the user's language; never compute. " +
  "While reading, call again with only reportId. No section returns summary and report.figures; section returns that page. Page with section, startAt (then nextStartAt), maxResults <=100; report every deviation. " +
  "A call that names a reportId takes reportId, section, startAt, maxResults: repeating the report's own projectKey, jql or epicKey is harmless; a different one is refused. " +
  "For comments post section comment verbatim. issuesWithoutTemplate means unjudged.";

export function jiraReportDeclaration(): ManagedMcpToolDeclaration {
  return Object.freeze({
    name: "jira.report",
    risk: "read",
    descriptor: createToolDescriptor({
      toolRef: createToolRef("keiko.jira.report", 1),
      description: DESCRIPTION,
      inputSchema: REPORT_INPUT,
      resultSchema: object(
        {
          outcome: { type: "string", enum: ["succeeded", "failed"] },
          reason: text(64),
          status: { type: "string", enum: JIRA_REPORT_STATUSES },
          reportId: text(64),
          progress: OPEN_OBJECT,
          report: OPEN_OBJECT,
          section: OPEN_OBJECT,
          exports: { type: "array", maxItems: 4, items: text(16) },
          comment: object({ section: text(16), use: text(256) }, ["section", "use"]),
          lastFailure: text(64),
          invalidArguments: { type: "array", maxItems: 16, items: text(64) },
          message: text(256),
          nextStartAt: { type: "integer", minimum: 0, maximum: 1000000000 },
        },
        ["outcome"],
      ),
      effects: ["connector-access"],
      actionMapping: [{ action: "jira.report", effects: ["connector-access"] }],
      policyReferences: ["adr-0128.d4"],
      handlerRequirement: { id: "jira.report", contractVersion: 1 },
      bounds: {
        maxArgumentBytes: 65536,
        maxResultBytes: JIRA_REPORT_RESULT_BYTES_MAX,
        maxResultCount: 100,
        maxDurationMs: JIRA_READ_DURATION_MS,
      },
      idempotency: "server-key-required",
      cancellation: "before-effect",
    }),
  });
}
