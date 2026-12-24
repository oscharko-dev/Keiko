import {
  isSafeAtlassianIdentifier,
  JIRA_REPORT_REQUIRED_FIELD_RULE,
  JIRA_REQUIREMENT_LABEL_PREFIX,
  JIRA_REPORT_STATUS_CATEGORIES,
  type JiraReportStatusCategory,
} from "@oscharko-dev/keiko-contracts/runtime/atlassian-connectors";
import { asArray, asRecord } from "./atlassian-sync-classify.js";
import { compareCodePoints } from "./jira-report-order.js";
import type {
  JiraReportComplianceChecker,
  JiraReportDeviation,
  JiraReportIssue,
} from "./jira-report-types.js";
import type { JiraReportEstimateScreens } from "./jira-report-estimate.js";
import type { JiraMutationRequest } from "./jira-managed-mutation-metadata.js";
import { jiraReportSprintTrace, type JiraReportSprintPlan } from "./jira-report-sprints.js";

/** Everything the parser needs from the instance and the request; derived once per report. */

export interface JiraReportFieldPlan {
  /** Custom fields that may name the issue's parent: discovered by schema shape or caller-named. */
  readonly parentFieldIds: readonly string[];
  /** The ones the caller named; they are never narrowed away. */
  readonly namedParentFieldIds: ReadonlySet<string>;
  /** Collects the parent fields that held a parent key on an issue; the report states the count. */
  readonly parentFieldsSeen: Set<string>;
  /** Collects discovered fields that held a value which is no issue key. */
  readonly parentFieldsNonKey: Set<string>;
  /** Discovered fields shown not to hold a parent: later pages no longer request them. */
  readonly parentFieldsRejected: Set<string>;
  /**
   * The parent keys a discovered field proposed, per issue. A field shown unreliable on a later
   * page takes its proposals back before the report is built.
   */
  readonly parentProposals: Map<string, readonly ParentProposal[]>;
  /** Requested fields omitted or unreadable in a hit; neither proves an empty value. */
  readonly omittedFields: Set<string>;
  readonly estimateFieldId: string | undefined;
  /** The other estimate field the search also reads; a hit that omits it simply holds no value. */
  readonly alternateEstimateFieldId: string | undefined;
  /**
   * Issue types whose create screen was read and does not carry the estimate field while another
   * type's does. A hit of such a type that lacks the field is an unestimated issue of a type that
   * has no estimate, not a field Jira withheld.
   */
  readonly estimateNotApplicableTypes: ReadonlySet<string>;
  readonly estimateScreens: JiraReportEstimateScreens;
  /** Per project: whether Jira delivers the estimate field, seen on a hit or asked once. */
  readonly estimateDelivery: Map<string, boolean>;
  /** Project and type pairs whose hits have carried the estimate field. */
  readonly estimateCarriers: Set<string>;
  readonly requirementIds: ReadonlySet<string>;
  readonly requiredByType: ReadonlyMap<string, readonly string[]>;
  readonly checker: JiraReportComplianceChecker | undefined;
  readonly includeDescription: boolean;
  /** Set for a sprint history report: the search then also reads each issue's change history. */
  readonly sprint?: JiraReportSprintPlan;
}

/** One discovered field's claim that an issue has the given parent. */
export type ParentProposal = readonly [fieldId: string, parentKey: string];

const ISSUE_KEY = /^[A-Za-z]\w{0,254}-[1-9]\d{0,17}$/u;
const RULE_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/u;
const SUBJECT_CHARS_MAX = 120;
/** A subject is one short line: control characters and line breaks become spaces. */
const CONTROL_CHARACTERS = /\p{Cc}+/gu;
function subjectOf(value: string | undefined): string | undefined {
  const subject = value?.replaceAll(CONTROL_CHARACTERS, " ").trim().slice(0, SUBJECT_CHARS_MAX);
  return subject === undefined || subject.length === 0 ? undefined : subject;
}
const TOKEN_PATTERN = /[A-Za-z0-9][A-Za-z0-9._-]*/gu;
const SUMMARY_MAX = 255;
const LABEL_CHARS_MAX = 255;
const CATEGORIES: ReadonlySet<string> = new Set(JIRA_REPORT_STATUS_CATEGORIES);

function reference(value: unknown): Record<string, unknown> | undefined {
  return asRecord(value);
}
function stringOf(value: unknown, max: number): string | undefined {
  return typeof value === "string" && value.length > 0 ? value.slice(0, max) : undefined;
}
function category(status: Record<string, unknown> | undefined): JiraReportStatusCategory {
  const key = reference(status?.statusCategory)?.key;
  return typeof key === "string" && CATEGORIES.has(key)
    ? (key as JiraReportStatusCategory)
    : "undefined";
}
/** A Jira value that names another issue: a key, or an object carrying one. */
function issueKeyOf(value: unknown): string | undefined {
  const key = typeof value === "string" ? value : reference(value)?.key;
  return isSafeAtlassianIdentifier(key) ? key : undefined;
}
/** A parent field proves itself by value: an issue key (or an object carrying one), nothing else. */
function parentFieldKeyOf(value: unknown): string | undefined {
  const key = typeof value === "string" ? value : reference(value)?.key;
  return typeof key === "string" && ISSUE_KEY.test(key) ? key : undefined;
}
function parentKeyOf(
  key: string,
  fields: Record<string, unknown>,
  plan: JiraReportFieldPlan,
): string | undefined {
  const system = issueKeyOf(fields.parent);
  if (system !== undefined) return system;
  const proposals: ParentProposal[] = [];
  for (const id of plan.parentFieldIds) {
    // Only an observed value can contradict a key proposed on another issue.
    if (!Object.hasOwn(fields, id)) continue;
    const proposed = parentFieldKeyOf(fields[id]);
    if (proposed !== undefined) {
      plan.parentFieldsSeen.add(id);
      proposals.push([id, proposed]);
    } else if (!plan.namedParentFieldIds.has(id) && !isEmptyJiraValue(fields[id])) {
      plan.parentFieldsNonKey.add(id);
    }
  }
  if (proposals.length > 0) plan.parentProposals.set(key, proposals);
  return proposals[0]?.[1];
}
/**
 * A discovered field is a parent field only when its values are issue keys everywhere or nowhere:
 * one that held something else besides a key is an app's business field that happens to mention an
 * issue, and one that never held a key is no parent field at all. Either way later pages stop
 * asking for it, and `retractRejectedParents` takes back what it proposed. A field the caller
 * named is the caller's mapping and is never narrowed.
 */
export function rejectNonParentFields(plan: JiraReportFieldPlan): void {
  for (const id of plan.parentFieldsNonKey) {
    plan.parentFieldsRejected.add(id);
    plan.parentFieldsSeen.delete(id);
  }
}
/** The issues with the parent their still-trusted fields propose; others are left as they are. */
export function retractRejectedParents(
  issues: ReadonlyMap<string, JiraReportIssue>,
  plan: JiraReportFieldPlan,
): ReadonlyMap<string, JiraReportIssue> {
  const result = new Map(issues);
  for (const [key, proposals] of plan.parentProposals) {
    const issue = result.get(key);
    const kept = proposals.find(([id]) => !plan.parentFieldsRejected.has(id));
    if (issue !== undefined && issue.parentKey !== kept?.[1])
      result.set(key, { ...issue, parentKey: kept?.[1] });
  }
  return result;
}
function linkedKeysOf(fields: Record<string, unknown>): readonly string[] {
  const keys = new Set<string>();
  for (const link of asArray(fields.issuelinks) ?? []) {
    const record = reference(link);
    for (const side of [record?.inwardIssue, record?.outwardIssue]) {
      const key = issueKeyOf(side);
      if (key !== undefined) keys.add(key);
    }
  }
  return [...keys].sort(compareCodePoints);
}
/** The project an issue key names. */
export function jiraReportProjectOf(key: string): string {
  return key.slice(0, key.lastIndexOf("-"));
}
/** A field's context is per project and issue type, so that pair is what a carrying hit vouches for. */
export function jiraReportCarrierOf(key: string, typeId: unknown): string {
  return `${jiraReportProjectOf(key)}/${String(typeId)}`;
}
/**
 * Jira omits a field from every hit of a type outside the field's context (by default Story Points
 * on a Bug or Task), whether or not a create screen lists it: that issue has no estimate. A value is
 * hidden where the type's screen lists the field, the metadata read failed or a hit of the same
 * project and type has carried it. Otherwise a type the metadata says lacks it does not have it,
 * and any other omission is hidden unless Jira delivers the field in the issue's project.
 */
function omissionHidesValue(plan: JiraReportFieldPlan, typeId: string, key: string): boolean {
  const { failed, types } = plan.estimateScreens;
  if (failed || types.has(typeId)) return true;
  if (plan.estimateCarriers.has(jiraReportCarrierOf(key, typeId))) return true;
  if (plan.estimateNotApplicableTypes.has(typeId)) return false;
  return plan.estimateDelivery.get(jiraReportProjectOf(key)) !== true;
}
function estimateOf(
  fields: Record<string, unknown>,
  plan: JiraReportFieldPlan,
  typeId: string,
  key: string,
): number | undefined {
  // An explicit null is unestimated; a requested field Jira withholds is unreadable evidence. A
  // field the issue's type does not have at all is neither: that issue is simply unestimated.
  if (plan.estimateFieldId === undefined) return undefined;
  if (!Object.hasOwn(fields, plan.estimateFieldId) && omissionHidesValue(plan, typeId, key))
    plan.omittedFields.add(plan.estimateFieldId);
  const value = fields[plan.estimateFieldId];
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}
/** A type the metadata says has no estimate field, and a hit that indeed holds no value for it. */
function notCarried(
  fields: Record<string, unknown>,
  plan: JiraReportFieldPlan,
  typeId: string,
): boolean {
  return (
    plan.estimateFieldId !== undefined &&
    plan.estimateNotApplicableTypes.has(typeId) &&
    !Object.hasOwn(fields, plan.estimateFieldId)
  );
}
function alternateOf(
  fields: Record<string, unknown>,
  plan: JiraReportFieldPlan,
): { readonly alternateEstimate: number } | Record<string, never> {
  const id = plan.alternateEstimateFieldId;
  const value = id === undefined ? undefined : fields[id];
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? { alternateEstimate: value }
    : {};
}
function unusableEstimate(
  fields: Record<string, unknown>,
  fieldId: string | undefined,
  estimate: number | undefined,
): boolean {
  return (
    fieldId !== undefined &&
    Object.hasOwn(fields, fieldId) &&
    fields[fieldId] !== null &&
    estimate === undefined
  );
}
/** Jira returns null (or an empty collection or string) for a field without a value. */
export function isEmptyJiraValue(value: unknown): boolean {
  if (value === null) return true;
  if (typeof value === "string") return value.trim().length === 0;
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === "object") return Object.keys(value).length === 0;
  return false;
}
function requiredDeviations(
  fields: Record<string, unknown>,
  typeId: string,
  plan: JiraReportFieldPlan,
): readonly JiraReportDeviation[] {
  const result: JiraReportDeviation[] = [];
  for (const fieldId of plan.requiredByType.get(typeId) ?? []) {
    if (!Object.hasOwn(fields, fieldId)) plan.omittedFields.add(fieldId);
    else if (isEmptyJiraValue(fields[fieldId]))
      result.push({ ruleId: JIRA_REPORT_REQUIRED_FIELD_RULE, fieldId });
  }
  return result;
}
/** Jira states an unassigned issue as `null`; a hit without the field says nothing about it. */
function assignedOf(fields: Record<string, unknown>, plan: JiraReportFieldPlan): boolean {
  if (!Object.hasOwn(fields, "assignee")) plan.omittedFields.add("assignee");
  return fields.assignee !== null && fields.assignee !== undefined;
}
function assigneeOf(fields: Record<string, unknown>): Pick<JiraReportIssue, "assignee"> {
  const raw = asRecord(fields.assignee);
  if (raw === undefined) return {};
  // An account Jira names without any handle is still somebody: never counted as unassigned.
  const id = stringOf(raw.name, 255) ?? stringOf(raw.key, 255) ?? stringOf(raw.accountId, 255);
  if (id === undefined) {
    const name = stringOf(raw.displayName, 255) ?? "(name not stated)";
    return { assignee: { id: `?${name}`, name } };
  }
  return { assignee: { id, name: stringOf(raw.displayName, 255) ?? id } };
}
/** Absent, null or unusable: not stated. A time the account may not see is never read as zero. */
function secondsOf(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}
function timeOf(fields: Record<string, unknown>): Pick<JiraReportIssue, "remaining" | "spent"> {
  const remaining = secondsOf(fields.timeestimate);
  const spent = secondsOf(fields.timespent);
  return {
    ...(remaining === undefined ? {} : { remaining }),
    ...(spent === undefined ? {} : { spent }),
  };
}
async function checkerDeviations(
  facts: Parameters<JiraReportComplianceChecker["check"]>[0],
  plan: JiraReportFieldPlan,
  request: JiraMutationRequest,
): Promise<readonly JiraReportDeviation[] | "unavailable"> {
  if (plan.checker === undefined) return [];
  const checked = await plan.checker.check(facts, request);
  if (checked === "unavailable") return checked;
  return checked.flatMap((item) => {
    const projected = safeCheckerDeviation(item);
    return projected === undefined ? [] : [projected];
  });
}
function safeCheckerDeviation(item: JiraReportDeviation): JiraReportDeviation | undefined {
  if (!RULE_ID_PATTERN.test(item.ruleId)) return undefined;
  const fieldId =
    item.fieldId !== undefined && /^\w{1,64}$/u.test(item.fieldId) ? item.fieldId : undefined;
  const subject = subjectOf(item.subject);
  return {
    ruleId: item.ruleId,
    ...(fieldId === undefined ? {} : { fieldId }),
    ...(subject === undefined ? {} : { subject }),
  };
}
function templateJudged(
  checker: JiraReportComplianceChecker | undefined,
  facts: Parameters<JiraReportComplianceChecker["check"]>[0],
  unavailable: boolean,
): boolean {
  return !unavailable && checker !== undefined && (checker.covers?.(facts) ?? true);
}
function dedupeDeviations(items: readonly JiraReportDeviation[]): readonly JiraReportDeviation[] {
  const seen = new Set<string>();
  const result: JiraReportDeviation[] = [];
  for (const item of items) {
    const id = `${item.ruleId}\u0000${item.fieldId ?? ""}\u0000${item.subject ?? ""}`;
    if (seen.has(id)) continue;
    seen.add(id);
    result.push(item);
  }
  return result.sort(
    (left, right) =>
      compareCodePoints(left.ruleId, right.ruleId) ||
      compareCodePoints(left.fieldId ?? "", right.fieldId ?? "") ||
      compareCodePoints(left.subject ?? "", right.subject ?? ""),
  );
}
/** A literal requirement id takes precedence over a generated trace label. */
function requirementIdFromLabel(label: string, ids: ReadonlySet<string>): string | undefined {
  if (ids.has(label)) return label;
  if (!label.startsWith(JIRA_REQUIREMENT_LABEL_PREFIX)) return undefined;
  const traced = label.slice(JIRA_REQUIREMENT_LABEL_PREFIX.length);
  return ids.has(traced) ? traced : undefined;
}
/** Only prose may add sentence punctuation after an identifier. */
function collectRequirements(
  ids: ReadonlySet<string>,
  labels: readonly string[],
  prose: readonly string[],
): readonly string[] {
  const found = new Set<string>();
  for (const label of labels) {
    const id = requirementIdFromLabel(label, ids);
    if (id !== undefined) found.add(id);
  }
  for (const text of prose) {
    for (const [token] of text.matchAll(TOKEN_PATTERN)) {
      const id = !ids.has(token) && token.endsWith(".") ? token.slice(0, -1) : token;
      if (ids.has(id)) found.add(id);
    }
  }
  return [...found].sort(compareCodePoints);
}
/**
 * Every label the response carries: the trace a write left on the issue and the requirement ids
 * are read from them, so no count cut may hide one. The memory budget charges each label.
 */
function labelsOf(fields: Record<string, unknown>, plan: JiraReportFieldPlan): readonly string[] {
  const labels = asArray(fields.labels);
  if (!labels?.every((item): item is string => typeof item === "string")) {
    plan.omittedFields.add("labels");
    return [];
  }
  return labels.map((label) => label.slice(0, LABEL_CHARS_MAX));
}
function referencedRequirements(
  summary: string,
  labels: readonly string[],
  fields: Record<string, unknown>,
  plan: JiraReportFieldPlan,
): readonly string[] {
  if (plan.requirementIds.size === 0) return [];
  if (typeof fields.summary !== "string") plan.omittedFields.add("summary");
  if (fields.description !== null && typeof fields.description !== "string")
    plan.omittedFields.add("description");
  const description = typeof fields.description === "string" ? fields.description : "";
  return collectRequirements(plan.requirementIds, labels, [summary, description]);
}
function checkerFacts(
  key: string,
  fields: Record<string, unknown>,
  plan: JiraReportFieldPlan,
  state: {
    readonly typeName: string;
    readonly typeId: string;
    readonly category: JiraReportStatusCategory;
  },
): Parameters<JiraReportComplianceChecker["check"]>[0] {
  const selected: Record<string, unknown> = {};
  for (const id of plan.checker?.fieldIds ?? [])
    if (Object.hasOwn(fields, id)) selected[id] = fields[id];
  return {
    key,
    projectKey: stringOf(reference(fields.project)?.key, 128) ?? "",
    issueTypeId: state.typeId,
    typeName: state.typeName,
    category: state.category,
    fields: selected,
  };
}

interface IssueIdentity {
  readonly key: string;
  readonly fields: Record<string, unknown>;
  readonly typeName: string;
  readonly typeId: string;
  readonly subtask: boolean;
}
function typeOf(
  fields: Record<string, unknown>,
): { readonly name: string; readonly id: string; readonly subtask: boolean } | undefined {
  const type = reference(fields.issuetype);
  const name = stringOf(type?.name, 255);
  return name === undefined
    ? undefined
    : { name, id: stringOf(type?.id, 32) ?? "", subtask: type?.subtask === true };
}
function identityOf(value: unknown): IssueIdentity | undefined {
  const raw = asRecord(value);
  const fields = asRecord(raw?.fields);
  const key = raw?.key;
  const type = fields === undefined ? undefined : typeOf(fields);
  if (fields === undefined || type === undefined || !isSafeAtlassianIdentifier(key))
    return undefined;
  return { key, fields, typeName: type.name, typeId: type.id, subtask: type.subtask };
}

function sprintTraceOf(
  value: unknown,
  plan: JiraReportFieldPlan,
): Pick<JiraReportIssue, "sprintTrace"> {
  return plan.sprint === undefined
    ? {}
    : { sprintTrace: jiraReportSprintTrace(value, plan.sprint) };
}

/** Project one Jira search hit onto the compact record. A hit without key and type is refused. */
export async function parseJiraReportIssue(
  value: unknown,
  plan: JiraReportFieldPlan,
  request: JiraMutationRequest,
): Promise<{ readonly issue: JiraReportIssue; readonly checkerUnavailable: boolean } | undefined> {
  const identity = identityOf(value);
  if (identity === undefined) return undefined;
  const { key, fields, typeName, typeId, subtask } = identity;
  const estimate = estimateOf(fields, plan, typeId, key);
  if (unusableEstimate(fields, plan.estimateFieldId, estimate)) return undefined;
  const status = reference(fields.status);
  const statusCategory = category(status);
  const summary = stringOf(fields.summary, SUMMARY_MAX) ?? "";
  const facts = checkerFacts(key, fields, plan, { typeName, typeId, category: statusCategory });
  const checked = await checkerDeviations(facts, plan, request);
  const checkerUnavailable = checked === "unavailable";
  const labels = labelsOf(fields, plan);
  const issue: JiraReportIssue = {
    key,
    typeName,
    subtask,
    summary,
    statusName: stringOf(status?.name, 255) ?? "",
    category: statusCategory,
    parentKey: parentKeyOf(key, fields, plan),
    linkedKeys: linkedKeysOf(fields),
    assigned: assignedOf(fields, plan),
    ...assigneeOf(fields),
    ...timeOf(fields),
    dueDate: stringOf(fields.duedate, 32),
    estimate,
    ...(notCarried(fields, plan, typeId) ? { estimateNotCarried: true as const } : {}),
    ...alternateOf(fields, plan),
    deviations: dedupeDeviations([
      ...requiredDeviations(fields, typeId, plan),
      ...(checkerUnavailable ? [] : checked),
    ]),
    templateJudged: templateJudged(plan.checker, facts, checkerUnavailable),
    requiredJudged: (plan.requiredByType.get(typeId)?.length ?? 0) > 0,
    requirementIds: referencedRequirements(summary, labels, fields, plan),
    labels,
    ...sprintTraceOf(value, plan),
  };
  return { issue, checkerUnavailable };
}
