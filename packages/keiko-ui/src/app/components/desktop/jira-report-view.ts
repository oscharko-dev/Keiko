import {
  JIRA_REPORT_INCOMPLETE_REASONS,
  JIRA_REPORT_FAILURE_REASONS,
  JIRA_REPORT_STATUSES,
  JIRA_REPORT_ESTIMATE_UNAVAILABLE_REASONS,
  type JiraReportEstimateUnavailableReason,
  type JiraReportIncompleteReason,
  type JiraReportFailureReason,
  type JiraReportStatus,
} from "@oscharko-dev/keiko-contracts/runtime/atlassian-connectors";

/** The open work as the tool converted it; the card only names the unit. */
export interface JiraReportEffort {
  readonly unit: "person-days" | "hours" | "field";
  readonly hoursPerDay?: number;
  readonly open: number;
  readonly remaining?: number;
  readonly unestimated: number;
  readonly perSprint?: number;
}

/** What the report card shows. Every figure is copied from the tool result; none is derived here. */
export interface JiraReportView {
  readonly reportId: string;
  readonly status: JiraReportStatus;
  readonly issuesRead: number;
  readonly issuesTotal: number | undefined;
  readonly reason: JiraReportIncompleteReason | undefined;
  readonly failure?: JiraReportFailureReason;
  readonly effort?: JiraReportEffort;
  readonly estimate:
    | { readonly available: true; readonly fieldId: string; readonly fieldName: string }
    | { readonly available: false; readonly reason: JiraReportEstimateUnavailableReason }
    | undefined;
  readonly figures:
    | {
        readonly total: number;
        readonly new: number;
        readonly indeterminate: number;
        readonly done: number;
        readonly donePercent: number;
        readonly issuesWithDeviations: number;
        readonly issuesJudged: number;
        readonly deviationCount: number;
        /** The issues a template judged, and those no template covers, with their issue types. */
        readonly issuesChecked: number;
        readonly issuesWithoutTemplate: number;
        readonly typesWithoutTemplate: readonly string[];
        readonly requiredFieldRules: "applied" | "partial" | "unavailable" | "not-requested";
        readonly uncoveredEpics: number;
        readonly orphans: number;
        /** `unobserved`: the scope shows no container, so the epic count is no established zero. */
        readonly containerRoles: "observed" | "unobserved";
        /** Parent relations that rest on a custom field whose role Jira does not state. */
        readonly inferredParentFields: number;
      }
    | undefined;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : undefined;
}
function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}
function listTotal(value: unknown): number | undefined {
  return count(record(value)?.total);
}
/** Every named member read as a count, or nothing at all when one is missing. */
function counts<Key extends string>(
  source: Record<string, unknown> | undefined,
  keys: readonly Key[],
): Record<Key, number> | undefined {
  const values = keys.map((key) => count(source?.[key]));
  return values.every((value) => value !== undefined)
    ? (Object.fromEntries(keys.map((key, index) => [key, values[index]])) as Record<Key, number>)
    : undefined;
}
type Figures = NonNullable<JiraReportView["figures"]>;
const REQUIRED_FIELD_STATES = ["applied", "partial", "unavailable", "not-requested"] as const;
/** What a template covers, as the result states it; a result that predates it states none uncovered. */
function templateCoverageOf(
  compliance: Record<string, unknown> | undefined,
): Pick<
  Figures,
  "issuesChecked" | "issuesWithoutTemplate" | "typesWithoutTemplate" | "requiredFieldRules"
> {
  const byType = compliance?.withoutTemplateByType;
  return {
    issuesChecked: count(compliance?.issuesChecked) ?? 0,
    issuesWithoutTemplate: count(compliance?.issuesWithoutTemplate) ?? 0,
    typesWithoutTemplate: Array.isArray(byType)
      ? byType.flatMap((item: unknown) => {
          const name = record(item)?.typeName;
          return typeof name === "string" ? [name] : [];
        })
      : [],
    requiredFieldRules:
      REQUIRED_FIELD_STATES.find((item) => item === compliance?.requiredFieldRules) ??
      "not-requested",
  };
}
function coverageOf(
  report: Record<string, unknown>,
): Pick<Figures, "uncoveredEpics" | "orphans" | "containerRoles"> | undefined {
  const coverage = record(report.coverage);
  const uncoveredEpics = listTotal(coverage?.uncoveredEpics);
  const orphans = listTotal(coverage?.orphans);
  const roles = coverage?.containerRoles;
  if (uncoveredEpics === undefined || orphans === undefined) return undefined;
  if (roles !== "observed" && roles !== "unobserved") return undefined;
  return { uncoveredEpics, orphans, containerRoles: roles };
}
function figuresOf(report: Record<string, unknown>): JiraReportView["figures"] {
  const project = record(record(report.progress)?.project);
  const status = counts(project, ["total", "new", "indeterminate", "done"] as const);
  const compliance = record(report.compliance);
  const audit = counts(compliance, [
    "issuesWithDeviations",
    "issuesJudged",
    "deviationCount",
  ] as const);
  const coverage = coverageOf(report);
  const inferred = count(record(report.hierarchy)?.inferredFieldCount);
  const percent = project?.donePercent;
  if (status === undefined || audit === undefined || coverage === undefined) return undefined;
  if (inferred === undefined || typeof percent !== "number") return undefined;
  return {
    ...status,
    ...audit,
    ...templateCoverageOf(compliance),
    ...coverage,
    donePercent: percent,
    inferredParentFields: inferred,
  };
}

const EFFORT_UNITS = ["person-days", "hours", "field"] as const;
function amount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}
function amounts<Key extends string>(
  source: Record<string, unknown>,
  keys: readonly Key[],
): Partial<Record<Key, number>> {
  return Object.fromEntries(
    keys.flatMap((key) => {
      const value = amount(source[key]);
      return value === undefined ? [] : [[key, value]];
    }),
  ) as Partial<Record<Key, number>>;
}
function effortOf(report: Record<string, unknown> | undefined): Pick<JiraReportView, "effort"> {
  const effort = record(report?.effort);
  const unit = EFFORT_UNITS.find((item) => item === effort?.unit);
  const open = amount(effort?.open);
  const unestimated = count(effort?.unestimated);
  if (effort === undefined || unit === undefined) return {};
  if (open === undefined || unestimated === undefined) return {};
  const optional = amounts(effort, ["hoursPerDay", "remaining", "perSprint"] as const);
  return { effort: { unit, open, unestimated, ...optional } };
}

function reportCompleteness(
  report: Record<string, unknown> | undefined,
): Pick<JiraReportView, "reason" | "failure"> {
  const completeness = record(report?.completeness);
  const reason = JIRA_REPORT_INCOMPLETE_REASONS.find((item) => item === completeness?.reason);
  const failure = JIRA_REPORT_FAILURE_REASONS.find((item) => item === completeness?.failure);
  return { reason, ...(failure === undefined ? {} : { failure }) };
}

function estimateOf(report: Record<string, unknown> | undefined): JiraReportView["estimate"] {
  const scope = record(report?.scope);
  if (scope === undefined) return undefined;
  if (scope.estimateUnit === "unavailable") {
    const reason = JIRA_REPORT_ESTIMATE_UNAVAILABLE_REASONS.find(
      (item) => item === scope.estimateUnavailableReason,
    );
    return { available: false, reason: reason ?? "metadata-unavailable" };
  }
  if (typeof scope.estimateFieldId !== "string") return undefined;
  return {
    available: true,
    fieldId: scope.estimateFieldId,
    fieldName:
      typeof scope.estimateFieldName === "string" ? scope.estimateFieldName : scope.estimateFieldId,
  };
}
/** Undefined for anything that is not a well-formed `jira.report` result. */
export function jiraReportView(data: unknown): JiraReportView | undefined {
  const result = record(data);
  const progress = record(result?.progress);
  const status = JIRA_REPORT_STATUSES.find((item) => item === result?.status);
  const read = count(progress?.issuesRead);
  if (
    result?.outcome !== "succeeded" ||
    typeof result.reportId !== "string" ||
    status === undefined ||
    read === undefined
  )
    return undefined;
  const report = record(result.report);
  const estimate = estimateOf(report);
  return {
    reportId: result.reportId,
    status,
    issuesRead: read,
    issuesTotal: count(progress?.issuesTotal),
    ...reportCompleteness(report),
    ...effortOf(report),
    estimate,
    figures: report === undefined ? undefined : figuresOf(report),
  };
}
