import type {
  JiraReportFailureReason,
  JiraReportIncompleteReason,
} from "@oscharko-dev/keiko-contracts/runtime/atlassian-connectors";
import type { JiraReportHttpDeps } from "./jira-report-http.js";
import type { JiraReportAlternateEstimate } from "./jira-report-estimate.js";
import type { JiraReportFieldPlan } from "./jira-report-issue.js";
import { jqlClause, reportJql } from "./jira-report-jql.js";
import type {
  JiraReportHierarchyFields,
  JiraReportRequiredFields,
} from "./jira-report-metadata.js";
import type {
  JiraReport,
  JiraReportCheckerPort,
  JiraReportIssue,
  JiraReportScope,
} from "./jira-report-types.js";

export { reportJql, stripJqlOrdering } from "./jira-report-jql.js";

/** Validated request arguments; the model supplies scope and options, never numbers. */
export interface JiraReportRequest {
  readonly projectKey: string | undefined;
  readonly jql: string | undefined;
  /** The scope arguments exactly as the caller sent them, for recognising a repeat of them. */
  readonly given?: Readonly<Partial<Record<"projectKey" | "jql" | "epicKey", string>>> | undefined;
  /**
   * An Epic whose members and their sub-tasks form the scope. Keiko composes the JQL from it and
   * states the clause it composed in the report's scope; it narrows the scope further, never widens.
   */
  readonly epicKey?: string | undefined;
  readonly estimateFieldId: string | undefined;
  /** The date overdue is judged against (UTC); the date of the first call when absent. */
  readonly asOf: string | undefined;
  readonly parentFieldIds: readonly string[];
  readonly requirementIds: readonly string[];
  /** A sprint history of this board: the tickets of its latest `sprintCount` closed sprints. */
  readonly sprintBoardId?: string | undefined;
  readonly sprintCount?: number | undefined;
  /** Readable names Keiko listed for derived requirement identifiers; see `JiraReportRequirementIds`. */
  readonly requirementLabels?: Readonly<Record<string, string>> | undefined;
}

export interface JiraReportSession {
  readonly id: string;
  /** Binds the report to the Chat that started it. */
  readonly owner: string;
  /** Binds it to the Jira instance and credential it was started with. */
  readonly fingerprint: string;
  readonly request: JiraReportRequest;
  scope: JiraReportScope;
  /** The other estimate field the search reads beside the configured one (#4356). */
  alternateEstimate: JiraReportAlternateEstimate | undefined;
  /** Jira withheld the configured estimate field on an issue: unreadable, never an empty value. */
  estimateWithheld: boolean;
  /** The query being read: the first window, or the current one of an Epic scope. */
  jql: string;
  /**
   * The queries of a scope that no single query can hold (an Epic's members, then the sub-tasks of
   * its members in chunks); empty for every other scope. They are read one after another and an
   * issue counts once however many queries select it.
   */
  windows: readonly string[];
  windowIndex: number;
  /** The keys the current window selected, to tell a repeat in it from a key of an earlier window. */
  windowKeys: Set<string>;
  /** The total the current window stated; a change while it is read means the scope moved. */
  windowTotal: number | undefined;
  /** The totals of the windows already read, and the issues they selected a second time. */
  settledTotal: number;
  duplicates: number;
  readonly startedAt: number;
  phase: "new" | "reading" | "finished";
  busy: boolean;
  lastUsedAt: number;
  plan: JiraReportFieldPlan | undefined;
  /** How the compliance checker was bound at the start; `unavailable` ends the report incomplete. */
  checker: JiraReport["compliance"]["checker"];
  hierarchy: JiraReportHierarchyFields | undefined;
  required: JiraReportRequiredFields | undefined;
  issues: Map<string, JiraReportIssue>;
  /** The last issue read; the next page starts at it, so a shifted scope shows at the boundary. */
  lastKey: string | undefined;
  startAt: number;
  total: number | undefined;
  pageSize: number;
  pageCeiling: number;
  successStreak: number;
  pageCount: number;
  bytes: number;
  transientFailures: number;
  /** How often Jira was asked whether it delivers the estimate field at all. */
  estimateProbeCount: number;
  initFailures: number;
  incomplete: JiraReportIncompleteReason | undefined;
  failure: JiraReportFailureReason | undefined;
  report: JiraReport | undefined;
}

function inferredFieldCount(plan: JiraReportSession["plan"]): number {
  if (plan === undefined) return 0;
  return [...plan.parentFieldsSeen].filter((id) => !plan.namedParentFieldIds.has(id)).length;
}

/** How the parent relation was found so far: counts and one closed word, never a field id. */
export function jiraReportHierarchyOf(session: JiraReportSession): JiraReport["hierarchy"] {
  const plan = session.plan;
  return {
    discovery: session.hierarchy?.discovery ?? "unavailable",
    fieldCount: plan?.parentFieldIds.length ?? 0,
    observedFieldCount: plan?.parentFieldsSeen.size ?? 0,
    rejectedFieldCount: plan?.parentFieldsRejected.size ?? 0,
    inferredFieldCount: inferredFieldCount(plan),
  };
}

export interface JiraReportReadDeps extends JiraReportHttpDeps {
  readonly now: () => number;
  readonly sliceMs: number;
  readonly memoryBudgetBytes: number;
  readonly checker: JiraReportCheckerPort | undefined;
}

export const JIRA_REPORT_INITIAL_PAGE_SIZE = 100;
export const JIRA_REPORT_MAX_PAGE_SIZE = 1000;
/** Retained size of one report while it is read and built; a safety bound, not a scope limit. */
export const JIRA_REPORT_SESSION_MAX_BYTES = 192 * 1024 * 1024;
// A record, its map entries, its graph entries and its export row at the peak of building.
const ISSUE_BASE_BYTES = 1200;
const CHARACTER_BYTES = 2;
const ENTRY_BYTES = 96;

/** What one issue keeps resident until the report is built; deliberately not an underestimate. */
export function jiraReportIssueCost(issue: JiraReportIssue): number {
  const text =
    issue.key.length +
    issue.summary.length +
    issue.statusName.length +
    issue.typeName.length +
    (issue.parentKey?.length ?? 0) +
    (issue.assignee === undefined ? 0 : issue.assignee.id.length + issue.assignee.name.length) +
    issue.linkedKeys.reduce((sum, key) => sum + key.length, 0) +
    issue.requirementIds.reduce((sum, id) => sum + id.length, 0) +
    issue.labels.reduce((sum, label) => sum + label.length, 0) +
    issue.deviations.reduce(
      (sum, item) => sum + item.ruleId.length + (item.fieldId?.length ?? 0),
      0,
    );
  const entries =
    issue.linkedKeys.length +
    issue.deviations.length +
    issue.requirementIds.length +
    issue.labels.length +
    (issue.sprintTrace?.facts.length ?? 0);
  return ISSUE_BASE_BYTES + CHARACTER_BYTES * text + ENTRY_BYTES * entries;
}

/** What the parent keys that discovered fields proposed for one issue keep resident until built. */
export function jiraReportProposalCost(plan: JiraReportFieldPlan, key: string): number {
  const proposals = plan.parentProposals.get(key) ?? [];
  return proposals.reduce(
    (sum, [id, parent]) => sum + CHARACTER_BYTES * (id.length + parent.length) + ENTRY_BYTES,
    0,
  );
}

function initialScope(request: JiraReportRequest, now: number): JiraReportScope {
  return {
    ...(request.projectKey === undefined ? {} : { projectKey: request.projectKey }),
    ...(request.epicKey === undefined ? {} : { epicKey: request.epicKey }),
    jql: request.jql === undefined ? "" : (jqlClause(request.jql) ?? ""),
    ...(request.estimateFieldId === undefined ? {} : { estimateFieldId: request.estimateFieldId }),
    estimateUnit: "unavailable",
    estimateSource: "unavailable",
    estimateUnavailableReason: "metadata-unavailable",
    asOf: request.asOf ?? new Date(now).toISOString().slice(0, 10),
    timeZone: "UTC",
  };
}

export function createJiraReportSession(input: {
  readonly id: string;
  readonly owner: string;
  readonly fingerprint: string;
  readonly request: JiraReportRequest;
  readonly now: number;
}): JiraReportSession {
  const { request } = input;
  return {
    id: input.id,
    owner: input.owner,
    fingerprint: input.fingerprint,
    request,
    scope: initialScope(request, input.now),
    alternateEstimate: undefined,
    estimateWithheld: false,
    jql: reportJql(request.projectKey, request.jql),
    windows: [],
    windowIndex: 0,
    windowKeys: new Set(),
    windowTotal: undefined,
    settledTotal: 0,
    duplicates: 0,
    startedAt: input.now,
    phase: "new",
    busy: false,
    lastUsedAt: input.now,
    plan: undefined,
    checker: "none",
    hierarchy: undefined,
    required: undefined,
    issues: new Map(),
    lastKey: undefined,
    startAt: 0,
    total: undefined,
    pageSize: JIRA_REPORT_INITIAL_PAGE_SIZE,
    pageCeiling: JIRA_REPORT_MAX_PAGE_SIZE,
    successStreak: 0,
    pageCount: 0,
    bytes: 0,
    transientFailures: 0,
    estimateProbeCount: 0,
    initFailures: 0,
    incomplete: undefined,
    failure: undefined,
    report: undefined,
  };
}
