import type {
  JiraReportExportFormat,
  JiraReportSection,
  JiraReportStatus,
} from "@oscharko-dev/keiko-contracts/runtime/atlassian-connectors";
import {
  JIRA_REPORT_EXPORT_FORMATS,
  JIRA_REPORT_RESULT_BYTES_MAX,
  JIRA_REPORT_RESULT_LIST_MAX,
} from "@oscharko-dev/keiko-contracts/runtime/atlassian-connectors";
import type {
  CatalogJsonObject,
  CatalogJsonValue,
} from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import { Buffer } from "node:buffer";
import { jiraReportCommentText } from "./jira-report-export.js";
import { jiraReportDataText } from "./jira-report-data-text.js";
import { jiraReportFigures, jiraReportPersonName, jiraReportUnit } from "./jira-report-figures.js";
import type {
  JiraReport,
  JiraReportProgress,
  JiraReportRequirementCoverage,
  JiraReportScope,
  JiraReportTypeProgress,
} from "./jira-report-types.js";
import type { JiraReportSession } from "./jira-report-session.js";

/** Entries of each list in the default summary; the sections page through the rest. */
export const JIRA_REPORT_SUMMARY_LIST_MAX = 15;
const SUMMARY_TYPE_MAX = 50;
/** Type-status combinations in the default summary; a project rarely has more than this. */
export const JIRA_REPORT_SUMMARY_STATUS_MAX = 60;

function progress(value: JiraReportProgress): CatalogJsonObject {
  return {
    total: value.total,
    new: value.new,
    indeterminate: value.indeterminate,
    done: value.done,
    noCategory: value.noCategory,
    donePercent: value.donePercent,
    estimate: value.estimate === null ? null : { ...value.estimate },
    time: value.time === null ? null : { ...value.time },
  };
}
/**
 * A summary list cut at `max` says how to read on (#4181): the `section` that pages it and the
 * `nextStartAt` to pass, as `jiraReportSectionPage` would. `offset` is where the list starts in
 * that section when the section holds other entries first. A list that is shown whole carries none.
 */
function listed(
  items: readonly CatalogJsonValue[],
  section: JiraReportSection,
  max = JIRA_REPORT_SUMMARY_LIST_MAX,
  offset = 0,
): CatalogJsonObject {
  const shown = items.slice(0, max);
  return {
    total: items.length,
    items: shown,
    ...(items.length > shown.length ? { section, nextStartAt: offset + shown.length } : {}),
  };
}
/**
 * A summary list of a table that `report.figures` states in full (#4356). The figures are the model's
 * one copy of such a table: a second list cut at `max` beside them reads as "the list" and was
 * quoted in place of them (15 of 37 epics). The list is therefore whole, when the whole table fits
 * under `max`, or no list at all: the size and where the section pages it, from `offset`.
 */
function listedOnce(
  items: readonly CatalogJsonValue[],
  section: JiraReportSection,
  max = JIRA_REPORT_SUMMARY_LIST_MAX,
  offset = 0,
): CatalogJsonObject {
  return items.length <= max
    ? listed(items, section, max, offset)
    : { total: items.length, section, nextStartAt: offset };
}
/** A list bounded for a tool result, with the true size beside it; the export carries every entry. */
function capped<Item extends CatalogJsonValue>(
  items: readonly Item[],
): { readonly items: readonly Item[]; readonly total: number } {
  return { items: items.slice(0, JIRA_REPORT_RESULT_LIST_MAX), total: items.length };
}
function typeItems(types: readonly JiraReportTypeProgress[]): CatalogJsonObject {
  const { items, total } = capped(types.map((type) => ({ ...type })));
  return { items, total };
}
function epicItems(report: JiraReport): readonly CatalogJsonObject[] {
  return report.epics.map((epic) => ({
    key: epic.key,
    summary: epic.summary,
    typeName: epic.typeName,
    statusName: epic.statusName,
    category: epic.category,
    external: epic.external,
    members: progress(epic.members),
    linked: progress(epic.linked),
    byType: typeItems(epic.byType),
  }));
}
function statusItems(report: JiraReport): readonly CatalogJsonObject[] {
  return report.progress.byStatus.map((item) => ({ ...item }));
}
function orphanItems(report: JiraReport): readonly CatalogJsonObject[] {
  return report.rows
    .filter((row) => row.classification === "orphan")
    .map((row) => ({
      key: row.issue.key,
      summary: row.issue.summary,
      typeName: row.issue.typeName,
      statusName: row.issue.statusName,
    }));
}
function deviationItems(report: JiraReport): readonly CatalogJsonObject[] {
  return report.compliance.deviations.map((item) => ({
    key: item.key,
    ruleIds: capped(item.ruleIds).items,
    fieldIds: capped(item.fieldIds).items,
    details: capped(item.details).items,
  }));
}
function coveredItem(item: JiraReportRequirementCoverage): CatalogJsonObject {
  return {
    id: item.id,
    covered: true,
    coveredBy: capped(item.coveredBy).items,
    coveredByTotal: item.coveredBy.length,
    coveringTotal: item.coveringTotal,
    coveringDone: item.coveringDone,
    itemCount: item.itemCount,
    done: item.done,
    byType: typeItems(item.byType),
  };
}
function uncoveredItem(
  id: string,
  names: Readonly<Record<string, string>>,
  derived: boolean,
): CatalogJsonObject {
  return {
    id,
    covered: false,
    ...(derived ? { derived: true } : {}),
    ...(Object.hasOwn(names, id) ? { label: names[id] ?? "" } : {}),
  };
}
/** The headline's covered, then its uncovered ones, then the derived units beside it, likewise. */
function requirementItems(report: JiraReport): readonly CatalogJsonObject[] {
  const requirements = report.coverage.requirements;
  if (requirements === undefined) return [];
  const { derived } = requirements;
  return [
    ...requirements.items.map(coveredItem),
    ...requirements.uncovered.map((id) => uncoveredItem(id, requirements.uncoveredLabels, false)),
    ...(derived === undefined
      ? []
      : [
          ...derived.items.map((item) => ({
            ...coveredItem(item),
            derived: true,
            ...(Object.hasOwn(derived.names, item.id)
              ? { label: derived.names[item.id] ?? "" }
              : {}),
          })),
          ...derived.uncovered.map((id) => uncoveredItem(id, derived.names, true)),
        ]),
  ];
}
function requirementsSummary(report: JiraReport): CatalogJsonValue {
  const requirements = report.coverage.requirements;
  if (requirements === undefined) return null;
  const { derived } = requirements;
  const all = requirementItems(report);
  const headline = requirements.items.length + requirements.uncovered.length;
  return {
    declared: requirements.declared,
    covered: requirements.covered,
    // The section pages the covered requirements first, then the uncovered ones.
    uncovered: listedOnce(
      requirements.uncovered,
      "requirements",
      undefined,
      requirements.items.length,
    ),
    items: listed(all.slice(0, requirements.items.length), "requirements"),
    ...(derived === undefined
      ? {}
      : {
          derived: {
            declared: derived.declared,
            covered: derived.covered,
            items: listed(
              all.slice(headline, headline + derived.items.length),
              "requirements",
              undefined,
              headline,
            ),
            uncovered: listedOnce(
              all.slice(headline + derived.items.length),
              "requirements",
              undefined,
              headline + derived.items.length,
            ),
          },
        }),
  };
}

/** The scope as plain JSON: the nested estimate field references are copied, not shared. */
function scopeView(scope: JiraReportScope): CatalogJsonObject {
  const { estimateConfigured, estimateAlso, ...flat } = scope;
  return {
    ...flat,
    ...(estimateConfigured === undefined ? {} : { estimateConfigured: { ...estimateConfigured } }),
    ...(estimateAlso === undefined ? {} : { estimateAlso: { ...estimateAlso } }),
  };
}
function completenessView(report: JiraReport): CatalogJsonObject {
  const { completeness } = report;
  return {
    complete: completeness.complete,
    ...(completeness.reason === undefined ? {} : { reason: completeness.reason }),
    ...(completeness.failure === undefined ? {} : { failure: completeness.failure }),
    issuesRead: completeness.issuesRead,
    ...(completeness.issuesTotal === undefined ? {} : { issuesTotal: completeness.issuesTotal }),
    pageCount: completeness.pageCount,
  };
}

/**
 * Which computed report a section page belongs to and how much of the scope it read (#4173). A
 * model that names a section on its first call, such as the comment it is asked to post, never sees
 * the summary; the page still says which report version it pages and whether that report is whole,
 * so the posted text can be matched to the report and its exports.
 */
export function jiraReportIdentity(report: JiraReport): CatalogJsonObject {
  return {
    digest: report.digest,
    generatedAt: report.generatedAt,
    completeness: completenessView(report),
  };
}

/** The bounded default view. Every figure is copied from the computed report. */
export function jiraReportSummary(report: JiraReport): CatalogJsonObject {
  const { compliance, coverage } = report;
  return {
    digest: report.digest,
    generatedAt: report.generatedAt,
    figures: jiraReportFigures(report),
    ...effortSummary(report),
    scope: scopeView(report.scope),
    completeness: completenessView(report),
    hierarchy: { ...report.hierarchy },
    progress: {
      project: progress(report.progress.project),
      byType: report.progress.byType.slice(0, SUMMARY_TYPE_MAX).map((type) => ({ ...type })),
      byStatus: listedOnce(statusItems(report), "statuses", JIRA_REPORT_SUMMARY_STATUS_MAX),
      byAssignee: listedOnce(assigneeItems(report), "assignees"),
      unassigned: report.progress.unassigned,
      overdue: report.progress.overdue,
    },
    epics: listedOnce(epicItems(report), "epics"),
    ...sprintSummary(report),
    compliance: {
      requiredFieldRules: compliance.requiredFieldRules,
      checker: compliance.checker,
      issuesChecked: compliance.issuesChecked,
      issuesJudged: compliance.issuesJudged,
      issuesWithoutTemplate: compliance.issuesWithoutTemplate,
      withoutTemplateByType: compliance.withoutTemplateByType
        .slice(0, SUMMARY_TYPE_MAX)
        .map((item) => ({ ...item })),
      issuesWithDeviations: compliance.issuesWithDeviations,
      deviationCount: compliance.deviationCount,
      byRule: compliance.byRule.map((item) => ({ ...item })),
      byDetail: capped(compliance.byDetail.map((item) => ({ ...item }))),
      deviations: listed(deviationItems(report), "deviations"),
    },
    coverage: {
      containerRoles: coverage.containerRoles,
      uncoveredEpics: listed(coverage.uncoveredEpics, "uncovered"),
      orphans: listed(orphanItems(report), "orphans"),
      requirements: requirementsSummary(report),
    },
  };
}

/**
 * The open work as the report card shows it, converted here so that neither the card nor the model
 * ever computes it: in person days where Jira states its hours per day, else in hours, or in the
 * estimate field's own unit.
 */
function remainingEffort(
  time: JiraReportProgress["time"],
  convert: (seconds: number) => number,
): CatalogJsonObject {
  return time?.remaining === undefined ? {} : { remaining: convert(time.remaining) };
}
function effortSummary(report: JiraReport): CatalogJsonObject {
  const { estimate, time } = report.progress.project;
  if (estimate === null) return {};
  const { estimateUnit, workingHoursPerDay: hoursPerDay } = report.scope;
  const convert = jiraReportUnit(report).of;
  const timed = estimateUnit === "seconds";
  const perSprint = report.sprints?.averageCompletedEstimate;
  const unit = hoursPerDay === undefined ? "hours" : "person-days";
  return {
    effort: {
      unit: timed ? unit : "field",
      ...(timed && hoursPerDay !== undefined ? { hoursPerDay } : {}),
      open: convert(estimate.remaining),
      ...(timed ? remainingEffort(time, convert) : {}),
      // The project estimate counts done issues too; this figure is about the open ones only.
      unestimated: report.progress.byAssignee.reduce((sum, item) => sum + item.unestimated, 0),
      ...(perSprint === undefined ? {} : { perSprint: convert(perSprint) }),
    },
  };
}

function sprintItems(report: JiraReport): readonly CatalogJsonObject[] {
  const estimated = report.progress.project.estimate !== null;
  return (report.sprints?.sprints ?? []).map((item) => {
    const { committedEstimate, completedEstimate, unestimated, name, ...counts } = item;
    return {
      ...counts,
      name: jiraReportDataText(name),
      ...(estimated ? { committedEstimate, completedEstimate, unestimated } : {}),
    };
  });
}
function sprintSummary(report: JiraReport): CatalogJsonObject {
  return report.sprints === undefined ? {} : { sprints: listed(sprintItems(report), "sprints") };
}
function assigneeItems(report: JiraReport): readonly CatalogJsonObject[] {
  const estimated = report.progress.project.estimate !== null;
  return report.progress.byAssignee.map((item) => {
    const { estimate, unestimated, name, ...counts } = item;
    return {
      ...counts,
      name: jiraReportPersonName(name),
      ...(estimated ? { estimate, unestimated } : {}),
    };
  });
}

type SectionItems = (report: JiraReport) => readonly CatalogJsonValue[];
/** The pageable lists by name; `summary` and `comment` are not lists. */
const SECTION_ITEMS: Readonly<Partial<Record<JiraReportSection, SectionItems>>> = {
  statuses: statusItems,
  epics: epicItems,
  assignees: assigneeItems,
  sprints: sprintItems,
  deviations: deviationItems,
  orphans: orphanItems,
  uncovered: (report) => [...report.coverage.uncoveredEpics],
  requirements: requirementItems,
};
function sectionItems(report: JiraReport, section: JiraReportSection): readonly CatalogJsonValue[] {
  return SECTION_ITEMS[section]?.(report) ?? [];
}

/** Serialized bytes the items of one section page may take; the rest is the result's envelope. */
export const JIRA_REPORT_SECTION_PAGE_BYTES_MAX = JIRA_REPORT_RESULT_BYTES_MAX / 2;

/**
 * The entries of one section page: at most `maxResults` from `startAt`, ending before the one that
 * would take the page past `budgetBytes` (always at least one, so paging advances). The page's
 * `nextStartAt` then continues where the fit stopped.
 */
export function fittedSectionItems<Item extends CatalogJsonValue>(
  all: readonly Item[],
  startAt: number,
  maxResults: number,
  budgetBytes = JIRA_REPORT_SECTION_PAGE_BYTES_MAX,
): readonly Item[] {
  const candidates = all.slice(startAt, startAt + maxResults);
  let bytes = 2;
  for (const [index, item] of candidates.entries()) {
    bytes += Buffer.byteLength(JSON.stringify(item)) + 1;
    if (index > 0 && bytes > budgetBytes) return candidates.slice(0, index);
  }
  return candidates;
}

/** One page of a list of the finished report; `nextStartAt` is present while more remains. */
export function jiraReportSectionPage(
  report: JiraReport,
  section: JiraReportSection,
  startAt: number,
  maxResults: number,
): CatalogJsonObject {
  if (section === "comment") return { name: section, text: jiraReportCommentText(report) };
  const all = sectionItems(report, section);
  const items = fittedSectionItems(all, startAt, maxResults);
  return {
    name: section,
    total: all.length,
    startAt,
    items,
    ...(startAt + items.length < all.length ? { nextStartAt: startAt + items.length } : {}),
  };
}

export function jiraReportState(session: JiraReportSession): JiraReportStatus {
  if (session.report === undefined) return "reading";
  return session.report.completeness.complete ? "complete" : "incomplete";
}
export function jiraReportProgressView(
  session: JiraReportSession,
  elapsedMs: number,
): CatalogJsonObject {
  const completeness = session.report?.completeness;
  return {
    issuesRead: completeness?.issuesRead ?? session.issues.size,
    ...((completeness?.issuesTotal ?? session.total) === undefined
      ? {}
      : { issuesTotal: completeness?.issuesTotal ?? session.total ?? 0 }),
    pageCount: session.pageCount,
    elapsedMs,
  };
}
export const JIRA_REPORT_EXPORTS_VIEW: readonly JiraReportExportFormat[] =
  JIRA_REPORT_EXPORT_FORMATS;
