import type {
  JiraReportFailureReason,
  JiraReportIncompleteReason,
} from "@oscharko-dev/keiko-contracts/runtime/atlassian-connectors";
import { JIRA_REPORT_FAILURE_REASONS } from "@oscharko-dev/keiko-contracts/runtime/atlassian-connectors";
import { asArray, asRecord } from "./atlassian-sync-classify.js";
import { buildJiraReport, type JiraReportInput } from "./jira-report-aggregate.js";
import { createJiraReportHttp, type JiraReportHttp } from "./jira-report-http.js";
import {
  parseJiraReportIssue,
  jiraReportCarrierOf,
  jiraReportProjectOf,
  rejectNonParentFields,
  retractRejectedParents,
  type JiraReportFieldPlan,
} from "./jira-report-issue.js";
import { jiraReportEstimateOutcome } from "./jira-report-estimate-outcome.js";
import { resolveJiraReportEpicScope } from "./jira-report-epic.js";
import { reportJql, jqlClause } from "./jira-report-jql.js";
import {
  fetchJiraReportPage,
  jiraReportCarries,
  jiraReportDelivers,
  type JiraReportDelivery,
} from "./jira-report-page.js";
import {
  jiraReportEstimateNotApplicableTypes,
  jiraReportEstimateScreens,
  resolveJiraReportEstimate,
} from "./jira-report-estimate.js";
import {
  discoverHierarchyFields,
  loadRequiredFields,
  type JiraReportFailure,
  type JiraReportHierarchyFields,
  type JiraReportRequiredFields,
} from "./jira-report-metadata.js";
import type {
  JiraReport,
  JiraReportCheckerPort,
  JiraReportComplianceChecker,
  JiraReportFieldCatalogEntry,
  JiraReportScope,
} from "./jira-report-types.js";
import {
  jiraReportHierarchyOf,
  jiraReportIssueCost,
  jiraReportProposalCost,
  type JiraReportReadDeps,
  type JiraReportSession,
} from "./jira-report-session.js";
import {
  JIRA_REPORT_SPRINTS_DEFAULT,
  jiraReportSprintClause,
  readJiraReportSprints,
  type JiraReportSprintPlan,
} from "./jira-report-sprints.js";

const GROWTH_STREAK = 4;
const TRANSIENT_FAILURE_LIMIT = 3;
const INIT_FAILURE_LIMIT = 2;
const TRANSIENT: ReadonlySet<string> = new Set(["timeout", "unavailable", "rate-limited"]);

/** The closed word for a Jira failure; a 400 on the search is the caller's query. */
export function jiraReportFailure(
  reason: JiraReportFailure,
  search: boolean,
): JiraReportFailureReason {
  if (reason === "field-validation") return search ? "invalid-jql" : "unavailable";
  if (reason === "auth-failed") return "auth";
  if (reason === "permission-denied") return "permission";
  return JIRA_REPORT_FAILURE_REASONS.find((value) => value === reason) ?? "unavailable";
}

function fieldPlan(
  session: JiraReportSession,
  hierarchy: JiraReportHierarchyFields,
  required: JiraReportRequiredFields,
  checker: JiraReportComplianceChecker | undefined,
): JiraReportFieldPlan {
  return {
    parentFieldIds: [...new Set([...hierarchy.parentFieldIds, ...session.request.parentFieldIds])],
    namedParentFieldIds: new Set(session.request.parentFieldIds),
    parentFieldsSeen: new Set(),
    parentFieldsNonKey: new Set(),
    parentFieldsRejected: new Set(),
    parentProposals: new Map(),
    omittedFields: new Set(),
    estimateFieldId: session.scope.estimateFieldId,
    alternateEstimateFieldId: session.alternateEstimate?.id,
    estimateNotApplicableTypes: jiraReportEstimateNotApplicableTypes(
      required,
      session.scope.estimateFieldId,
    ),
    estimateScreens: jiraReportEstimateScreens(required, session.scope.estimateFieldId),
    estimateDelivery: new Map(),
    estimateCarriers: new Set(),
    requirementIds: new Set(session.request.requirementIds),
    requiredByType: required.byType,
    checker,
    includeDescription: session.request.requirementIds.length > 0,
  };
}

function completenessOf(
  session: JiraReportSession,
  reason: JiraReportIncompleteReason | undefined,
): JiraReportInput["completeness"] {
  return {
    complete: reason === undefined,
    ...(reason === undefined ? {} : { reason }),
    ...(reason === undefined || session.failure === undefined ? {} : { failure: session.failure }),
    issuesRead: session.issues.size,
    issuesTotal: session.total,
    pageCount: session.pageCount,
  };
}
function reportInput(
  session: JiraReportSession,
  deps: JiraReportReadDeps,
  reason: JiraReportIncompleteReason | undefined,
): JiraReportInput {
  const { request } = session;
  const estimate = jiraReportEstimateOutcome(
    [...session.issues.values()],
    session.scope,
    session.alternateEstimate,
    session.estimateWithheld,
  );
  return {
    issues: estimate.issues,
    scope: estimate.scope,
    completeness: completenessOf(session, reason),
    hierarchy: jiraReportHierarchyOf(session),
    requiredFieldRules:
      request.projectKey === undefined
        ? "not-requested"
        : (session.required?.state ?? "unavailable"),
    checker: session.checker,
    declaredRequirements: request.requirementIds,
    requirementLabels: request.requirementLabels ?? {},
    now: new Date(deps.now()),
    ...(session.plan?.sprint === undefined || session.request.sprintBoardId === undefined
      ? {}
      : { sprint: { boardId: session.request.sprintBoardId, plan: session.plan.sprint } }),
  };
}
function finish(
  session: JiraReportSession,
  deps: JiraReportReadDeps,
  reason?: JiraReportIncompleteReason,
): void {
  const unchanged = session.total === undefined || session.issues.size === session.total;
  const incomplete =
    reason ??
    (unchanged ? undefined : "scope-changed") ??
    (session.checker === "unavailable" ? "template-unreadable" : undefined);
  session.incomplete = incomplete;
  if (session.plan !== undefined) {
    session.issues = new Map(retractRejectedParents(session.issues, session.plan));
    session.plan.parentProposals.clear();
  }
  session.report = buildJiraReportOf(session, deps, incomplete);
  session.issues = new Map();
  session.phase = "finished";
}
function buildJiraReportOf(
  session: JiraReportSession,
  deps: JiraReportReadDeps,
  incomplete: JiraReportIncompleteReason | undefined,
): ReturnType<typeof buildJiraReport> {
  return buildJiraReport(reportInput(session, deps, incomplete));
}

type BoundChecker = JiraReportComplianceChecker | "none" | "unavailable";

/** A binder resolves against the instance's field list; a plain checker applies as it is. */
function bindChecker(
  port: JiraReportCheckerPort | undefined,
  catalog: readonly JiraReportFieldCatalogEntry[] | undefined,
): BoundChecker {
  if (port === undefined) return "none";
  return "bind" in port ? port.bind(catalog) : port;
}
function checkerState(checker: BoundChecker): JiraReport["compliance"]["checker"] {
  return typeof checker === "string" ? checker : "applied";
}

/** Jira's own hours per working day; a report never assumes one when Jira does not say. */
async function workingHoursPerDay(
  http: JiraReportHttp,
): Promise<Pick<JiraReportScope, "workingHoursPerDay" | "workingHoursUnread">> {
  const read = await http.getRecord("configuration");
  if (!read.ok) return read.reason === "not-found" ? {} : { workingHoursUnread: true };
  const hours = asRecord(read.body.timeTrackingConfiguration)?.workingHoursPerDay;
  return typeof hours === "number" && hours > 0 && hours <= 24 ? { workingHoursPerDay: hours } : {};
}

/** What keeps a report from being trusted: metadata the figures depend on that could not be read. */
function initializationProblem(
  session: JiraReportSession,
  hierarchy: JiraReportHierarchyFields,
  required: JiraReportRequiredFields,
): JiraReportFailure | undefined {
  // Named parent fields stand in for discovery; the caller took responsibility for them.
  if (hierarchy.discovery === "unavailable" && session.request.parentFieldIds.length === 0)
    return hierarchy.reason ?? "unavailable";
  if (session.request.projectKey !== undefined && required.state !== "applied")
    return required.reason ?? "unavailable";
  return undefined;
}
/** Composes the Epic scope into the query windows; its failure is an initialization problem. */
async function resolveEpic(
  session: JiraReportSession,
  http: JiraReportHttp,
  hierarchy: JiraReportHierarchyFields,
): Promise<JiraReportFailure | "scope-changed" | undefined> {
  const { epicKey, projectKey, jql } = session.request;
  if (epicKey === undefined) return undefined;
  const epic = await resolveJiraReportEpicScope(http, epicKey, hierarchy.catalog);
  if (epic.kind === "moved") return "scope-changed";
  if (epic.kind === "failed") return epic.reason;
  const caller = jql === undefined ? "" : (jqlClause(jql) ?? "");
  const within = (clause: string): string =>
    reportJql(projectKey, caller.length === 0 ? clause : `(${caller}) AND (${clause})`);
  const { scope } = epic;
  session.windows = scope.windows.map(within);
  session.jql = session.windows[0] ?? session.jql;
  session.scope = {
    ...session.scope,
    jql: caller.length === 0 ? scope.clause : `(${caller}) AND (${scope.clause})`,
    epicMemberCount: scope.memberCount,
    epicMembersDigest: scope.membersDigest,
    epicLink: scope.link,
  };
  return undefined;
}
/** The figures' estimate fields and Jira's working hours; the estimate read's failure, if any. */
async function applyEstimate(
  session: JiraReportSession,
  http: JiraReportHttp,
  required: JiraReportRequiredFields,
  hierarchy: JiraReportHierarchyFields,
): Promise<JiraReportFailure | undefined> {
  const { failure, alternate, ...estimate } = await resolveJiraReportEstimate(
    http,
    session.request,
    required,
    hierarchy.catalog,
  );
  const { estimateUnavailableReason: _previousReason, ...scope } = session.scope;
  session.scope = { ...scope, ...estimate, ...(await workingHoursPerDay(http)) };
  session.alternateEstimate = alternate;
  return failure;
}

type SprintOutcome =
  | { readonly kind: "plan"; readonly plan: JiraReportSprintPlan }
  | { readonly kind: "failed"; readonly reason: JiraReportFailure };

/** Jira refuses `key is EMPTY`; a board without a sprint still needs a query that finds nothing. */
function sprintClauseOf(plan: JiraReportSprintPlan): string {
  return plan.sprints.length === 0
    ? "sprint is EMPTY AND sprint is not EMPTY"
    : jiraReportSprintClause(plan);
}

/** For a sprint history: the board's sprints, and a query narrowed to the tickets in them. */
async function applySprints(
  session: JiraReportSession,
  http: JiraReportHttp,
): Promise<SprintOutcome | undefined> {
  const { sprintBoardId, sprintCount, projectKey, jql } = session.request;
  if (sprintBoardId === undefined) return undefined;
  const read = await readJiraReportSprints(
    http,
    {
      boardId: sprintBoardId,
      count: sprintCount ?? JIRA_REPORT_SPRINTS_DEFAULT,
      estimateFieldId: session.scope.estimateFieldId,
      estimateFieldName: session.scope.estimateFieldName,
      ...(session.alternateEstimate === undefined ? {} : { alternate: session.alternateEstimate }),
    },
    session.hierarchy?.catalog,
  );
  // An instance without a Sprint field has no sprints to report on.
  if (read.kind === "failed")
    return {
      kind: "failed",
      reason: read.reason === "no-sprint-field" ? "unavailable" : read.reason,
    };
  const clause = jql === undefined ? "" : (jqlClause(jql) ?? "");
  const sprintClause = sprintClauseOf(read.plan);
  const narrowed = clause.length === 0 ? sprintClause : `(${clause}) AND ${sprintClause}`;
  session.jql = reportJql(projectKey, narrowed);
  session.scope = { ...session.scope, jql: narrowed, sprintBoardId };
  return read;
}

async function initialize(
  session: JiraReportSession,
  deps: JiraReportReadDeps,
  http: JiraReportHttp,
): Promise<void> {
  const hierarchy = await discoverHierarchyFields(http);
  const required: JiraReportRequiredFields =
    session.request.projectKey === undefined
      ? { state: "unavailable", byType: new Map() }
      : await loadRequiredFields(http, session.request.projectKey);
  session.hierarchy = hierarchy;
  session.required = required;
  const problem =
    initializationProblem(session, hierarchy, required) ??
    (await resolveEpic(session, http, hierarchy));
  if (problem === "scope-changed") {
    finish(session, deps, "scope-changed");
    return;
  }
  if (problem !== undefined) {
    // The next call asks again; a second failure ends the report instead of degrading it silently.
    session.failure = jiraReportFailure(problem, false);
    session.initFailures += 1;
    if (session.initFailures >= INIT_FAILURE_LIMIT) finish(session, deps, "read-failed");
    return;
  }
  await planReading(session, deps, http, hierarchy, required);
}

/** The estimate, the sprints and the checker decide which fields the search reads. */
async function planReading(
  session: JiraReportSession,
  deps: JiraReportReadDeps,
  http: JiraReportHttp,
  hierarchy: JiraReportHierarchyFields,
  required: JiraReportRequiredFields,
): Promise<void> {
  const checker = bindChecker(deps.checker, hierarchy.catalog);
  session.checker = checkerState(checker);
  const estimate = await applyEstimate(session, http, required, hierarchy);
  const sprints = estimate === undefined ? await applySprints(session, http) : undefined;
  const failure = estimate ?? (sprints?.kind === "failed" ? sprints.reason : undefined);
  if (failure !== undefined) {
    session.failure = jiraReportFailure(failure, false);
    finish(session, deps, "read-failed");
    return;
  }
  const plan = fieldPlan(
    session,
    hierarchy,
    required,
    typeof checker === "string" ? undefined : checker,
  );
  session.plan = sprints?.kind === "plan" ? { ...plan, sprint: sprints.plan } : plan;
  session.failure = undefined;
  session.phase = "reading";
}

interface PageRead {
  readonly issues: readonly unknown[];
  readonly total: number;
}
/**
 * A search page is evidence of completion only with Jira's own pagination coordinates: the total
 * is a non-negative integer, the page starts where it was asked to, and it holds no more issues
 * than the total leaves after that offset. Anything else is a malformed payload, never an
 * empty or complete scope.
 */
function readPage(body: Record<string, unknown>, startAt: number): PageRead | undefined {
  const issues = asArray(body.issues);
  const { total } = body;
  if (issues === undefined || typeof total !== "number") return undefined;
  if (!Number.isSafeInteger(total) || total < 0) return undefined;
  if (body.startAt !== startAt || startAt + issues.length > total) return undefined;
  return { issues, total };
}
type Ingest = "ok" | "invalid" | "repeated" | "budget" | "omitted" | "slice";
/** How a page ended: a delivery probe that got no answer carries its cause. */
type Ingested = Ingest | { readonly unanswered: JiraReportFailure };
type ParsedIssue = Exclude<Awaited<ReturnType<typeof parseJiraReportIssue>>, undefined>;
/** A hit contributes observations only when it survives the slice and is retained. */
function issueFieldPlan(plan: JiraReportFieldPlan): JiraReportFieldPlan {
  return {
    ...plan,
    parentFieldsSeen: new Set(),
    parentFieldsNonKey: new Set(),
    parentProposals: new Map(),
    omittedFields: new Set(),
  };
}
function retainFieldObservations(plan: JiraReportFieldPlan, observed: JiraReportFieldPlan): void {
  for (const id of observed.parentFieldsSeen) plan.parentFieldsSeen.add(id);
  for (const id of observed.parentFieldsNonKey) plan.parentFieldsNonKey.add(id);
  for (const [key, proposals] of observed.parentProposals) plan.parentProposals.set(key, proposals);
}
function retainIssue(
  session: JiraReportSession,
  parsed: ParsedIssue,
  plan: JiraReportFieldPlan,
  budget: number,
): Ingest {
  const { issue } = parsed;
  if (plan.omittedFields.size > 0) return "omitted";
  // A key repeated inside one window is a shifted offset and ends the read as before; only a key an
  // earlier window selected is a duplicate, which counts once and keeps its place.
  if (session.windowKeys.has(issue.key)) return "repeated";
  session.windowKeys.add(issue.key);
  if (session.issues.has(issue.key)) session.duplicates += 1;
  else {
    session.issues.set(issue.key, issue);
    session.bytes += jiraReportIssueCost(issue) + jiraReportProposalCost(plan, issue.key);
  }
  session.lastKey = issue.key;
  session.startAt += 1;
  if (parsed.checkerUnavailable) session.checker = "unavailable";
  return session.bytes > budget ? "budget" : "ok";
}
interface PageAdmission {
  readonly http: JiraReportHttp;
  readonly deadline: number;
  readonly deps: JiraReportReadDeps;
  readonly signal: AbortSignal;
}
function sliceAvailable({ deps, deadline, signal }: PageAdmission): boolean {
  return !signal.aborted && deps.now() < deadline;
}
function nativeSliceAvailable(plan: JiraReportFieldPlan, admission: PageAdmission): boolean {
  return plan.checker?.requiresNativeEvidence !== true || sliceAvailable(admission);
}
/** A hit that carries the field, even empty, shows that Jira delivers it in that project. */
function noteEstimateDelivery(plan: JiraReportFieldPlan, raws: readonly unknown[]): void {
  const field = plan.estimateFieldId;
  // Only a custom field has a context; Jira leaves a native one out only where it withholds it.
  if (field?.startsWith("customfield_") !== true) return;
  for (const raw of raws) {
    const key = asRecord(raw)?.key;
    if (typeof key !== "string" || !jiraReportCarries(raw, field)) continue;
    plan.estimateDelivery.set(jiraReportProjectOf(key), true);
    plan.estimateCarriers.add(jiraReportCarrierOf(key, issueTypeIdOf(raw)));
  }
}
function issueTypeIdOf(raw: unknown): unknown {
  return asRecord(asRecord(asRecord(raw)?.fields)?.issuetype)?.id;
}
/** Whether the create screens leave this hit's omission of the estimate field unexplained. */
function screensLeaveOpen(plan: JiraReportFieldPlan, raw: unknown): boolean {
  const { failed, types } = plan.estimateScreens;
  const typeId = issueTypeIdOf(raw);
  return !failed && typeof typeId === "string" && !types.has(typeId);
}
/** What a probe would ask for this hit: nothing where the screens or an earlier answer settle it. */
function deliveryQuestion(
  plan: JiraReportFieldPlan,
  raw: unknown,
): { readonly field: string; readonly project: string; readonly id: string } | undefined {
  const field = plan.estimateFieldId ?? "";
  const id = /^customfield_(\d{1,16})$/u.exec(field)?.[1];
  const key = asRecord(raw)?.key;
  if (!plan.omittedFields.has(field) || id === undefined || typeof key !== "string") return;
  if (!screensLeaveOpen(plan, raw)) return;
  const project = jiraReportProjectOf(key);
  return plan.estimateDelivery.has(project) ? undefined : { field, project, id };
}
/**
 * An omission neither the create screens nor any hit explains: ask for one issue of the omitting
 * issue's project that holds a value. Jira returns the field with it unless it is not delivered.
 */
async function askEstimateDelivery(
  session: JiraReportSession,
  observed: JiraReportFieldPlan,
  raw: unknown,
  { http }: PageAdmission,
): Promise<JiraReportDelivery | undefined> {
  const question = deliveryQuestion(observed, raw);
  if (question === undefined) return undefined;
  const { field, project, id } = question;
  session.estimateProbeCount += 1;
  const jql = reportJql(project, `cf[${id}] is not EMPTY`);
  const answer = await jiraReportDelivers(http, jql, field);
  if (answer.kind === "answered") observed.estimateDelivery.set(project, answer.delivered);
  return answer;
}
/** Runs the probe a hit needs and says whether to read that hit again or how to end the page. */
async function settleEstimateDelivery(
  session: JiraReportSession,
  observed: JiraReportFieldPlan,
  raw: unknown,
  admission: PageAdmission,
  index: number,
): Promise<"delivered" | "slice" | Exclude<Ingested, Ingest> | undefined> {
  // A probe is a request of its own: past the slice it waits, once this page has kept a hit.
  if (index > 0 && !sliceAvailable(admission) && deliveryQuestion(observed, raw) !== undefined)
    return "slice";
  const answer = await askEstimateDelivery(session, observed, raw, admission);
  if (answer?.kind === "failed") return { unanswered: answer.reason };
  return answer?.delivered === true ? "delivered" : undefined;
}
/** The configured estimate field Jira withheld on an issue: unreadable, so no fallback may claim it empty. */
function noteWithheldEstimate(
  session: JiraReportSession,
  plan: JiraReportFieldPlan,
  observed: JiraReportFieldPlan,
  retained: Ingest,
): void {
  if (retained === "omitted" && observed.omittedFields.has(plan.estimateFieldId ?? ""))
    session.estimateWithheld = true;
}
/** Retains a parsed hit and records what its fields showed. */
function admitIssue(
  session: JiraReportSession,
  parsed: Parameters<typeof retainIssue>[1],
  plan: JiraReportFieldPlan,
  observed: JiraReportFieldPlan,
  admission: PageAdmission,
): ReturnType<typeof retainIssue> {
  const retained = retainIssue(session, parsed, observed, admission.deps.memoryBudgetBytes);
  noteWithheldEstimate(session, plan, observed, retained);
  if (retained === "ok" || retained === "budget") retainFieldObservations(plan, observed);
  return retained;
}
/** Sequential issue admission bounds concurrency; each issue's independent parents share the HTTP gate. */
async function ingestPage(
  session: JiraReportSession,
  raws: readonly unknown[],
  plan: JiraReportFieldPlan,
  admission: PageAdmission,
  index = 0,
): Promise<Ingested> {
  if (index === raws.length) return "ok";
  if (index === 0) noteEstimateDelivery(plan, raws);
  if (!nativeSliceAvailable(plan, admission)) return "slice";
  const observed = issueFieldPlan(plan);
  const parsed = await parseJiraReportIssue(raws[index], observed, admission.http.request);
  if (!nativeSliceAvailable(plan, admission)) return "slice";
  if (parsed === undefined) return "invalid";
  const probed = await settleEstimateDelivery(session, observed, raws[index], admission, index);
  // Read the same hit again once Jira has shown that it does deliver the field.
  if (probed === "delivered") return ingestPage(session, raws, plan, admission, index);
  if (probed !== undefined) return probed;
  const retained = admitIssue(session, parsed, plan, observed, admission);
  return retained === "ok" ? ingestPage(session, raws, plan, admission, index + 1) : retained;
}
function adaptPageSize(session: JiraReportSession, truncated: boolean): void {
  if (truncated) {
    session.pageCeiling = Math.max(1, Math.floor(session.pageSize / 2));
    session.pageSize = session.pageCeiling;
    session.successStreak = 0;
    return;
  }
  session.successStreak += 1;
  if (session.successStreak >= GROWTH_STREAK && session.pageSize < session.pageCeiling) {
    session.pageSize = Math.min(session.pageSize * 2, session.pageCeiling);
    session.successStreak = 0;
  }
}
function onPageFailure(
  session: JiraReportSession,
  deps: JiraReportReadDeps,
  reason: JiraReportFailure,
): void {
  // A body over the transport cap reads as a malformed payload: ask for fewer issues per page.
  if (reason === "malformed-payload" && session.pageSize > 1) {
    adaptPageSize(session, true);
    return;
  }
  session.failure = jiraReportFailure(reason, true);
  if (reason === "malformed-payload") {
    finish(session, deps, "issue-too-large");
    return;
  }
  countReadFailure(session, deps, reason);
}
/** A passing cause is asked again up to the limit; any other one ends the report. */
function countReadFailure(
  session: JiraReportSession,
  deps: JiraReportReadDeps,
  reason: JiraReportFailure,
): void {
  session.transientFailures += 1;
  if (!TRANSIENT.has(reason) || session.transientFailures >= TRANSIENT_FAILURE_LIMIT)
    finish(session, deps, "read-failed");
}

/** The page's own new issues. A page that starts at the last issue read proves nothing moved. */
function newIssuesOf(
  session: JiraReportSession,
  page: PageRead,
  overlap: number,
): readonly unknown[] | undefined {
  if (overlap === 0) return page.issues;
  const first = asRecord(page.issues[0]);
  return first?.key === session.lastKey ? page.issues.slice(1) : undefined;
}
function scopeMoved(session: JiraReportSession, page: PageRead): boolean {
  return session.windowTotal !== undefined && page.total !== session.windowTotal;
}
/** The next query of a multi-window scope, or the end of the report after the last one. */
function endWindow(session: JiraReportSession, deps: JiraReportReadDeps): void {
  const next = session.windows[session.windowIndex + 1];
  if (next === undefined) {
    finish(session, deps);
    return;
  }
  session.settledTotal += session.windowTotal ?? 0;
  session.windowTotal = undefined;
  session.windowIndex += 1;
  session.jql = next;
  session.startAt = 0;
  session.lastKey = undefined;
  session.windowKeys = new Set();
}
async function onPageRead(
  session: JiraReportSession,
  deps: JiraReportReadDeps,
  page: PageRead,
  overlap: number,
  admission: PageAdmission,
): Promise<void> {
  const plan = session.plan;
  const fresh = newIssuesOf(session, page, overlap);
  if (plan === undefined) {
    finish(session, deps, "read-failed");
    return;
  }
  if (fresh === undefined || scopeMoved(session, page)) {
    finish(session, deps, "scope-changed");
    return;
  }
  const ingested = await ingestPage(session, fresh, plan, admission);
  rejectNonParentFields(plan);
  session.pageCount += 1;
  session.windowTotal = page.total;
  session.total = session.settledTotal + page.total - session.duplicates;
  // A probe that got no answer is a failed read with its own cause, never a refusal.
  if (typeof ingested !== "string") {
    session.failure = jiraReportFailure(ingested.unanswered, false);
    countReadFailure(session, deps, ingested.unanswered);
    return;
  }
  session.transientFailures = 0;
  session.failure = undefined;
  if (ingested === "slice") return;
  adaptPageSize(session, false);
  if (ingested !== "ok") finishUnread(session, deps, ingested);
  else if (fresh.length === 0 || session.startAt >= page.total) endWindow(session, deps);
}
/** A hit the report could not take ends it, with the reason and, where there is one, the cause. */
function finishUnread(
  session: JiraReportSession,
  deps: JiraReportReadDeps,
  ingested: Exclude<Ingest, "ok" | "slice">,
): void {
  const reasons = {
    invalid: "read-failed",
    omitted: "read-failed",
    repeated: "scope-changed",
    budget: "memory-budget",
  } as const;
  // A field the account may not see is left out of the hit; the report cannot count it as empty.
  if (ingested === "omitted") session.failure = "permission";
  if (ingested === "invalid") session.failure = "malformed-payload";
  finish(session, deps, reasons[ingested]);
}
async function readNextPage(session: JiraReportSession, admission: PageAdmission): Promise<void> {
  const { deps, http } = admission;
  if (session.plan === undefined) {
    finish(session, deps, "read-failed");
    return;
  }
  const overlap = session.pageSize > 1 && session.lastKey !== undefined ? 1 : 0;
  const fetched = await fetchJiraReportPage(http, session.plan, {
    jql: session.jql,
    startAt: session.startAt - overlap,
    maxResults: session.pageSize,
  });
  if (fetched.kind === "moved") {
    finish(session, deps, "scope-changed");
    return;
  }
  if (fetched.kind === "failed") {
    onPageFailure(session, deps, fetched.reason);
    return;
  }
  const page = readPage(fetched.body, session.startAt - overlap);
  if (page !== undefined) await onPageRead(session, deps, page, overlap, admission);
  else {
    // Jira answered, but without coherent pagination: fewer issues per page cannot repair that.
    session.failure = "malformed-payload";
    finish(session, deps, "read-failed");
  }
}

async function pump(session: JiraReportSession, admission: PageAdmission): Promise<void> {
  if (session.phase !== "reading" || !sliceAvailable(admission)) return;
  const { transientFailures } = session;
  await readNextPage(session, admission);
  // A transient failure ends this slice; the next call of the tool resumes at the same offset.
  if (session.transientFailures > transientFailures) return;
  await pump(session, admission);
}

/** Read Jira until the scope is complete or the slice ends; the session carries the progress. */
export async function advanceJiraReportSession(
  session: JiraReportSession,
  deps: JiraReportReadDeps,
): Promise<void> {
  const deadline = deps.now() + deps.sliceMs;
  const signal = AbortSignal.any([
    deps.signal,
    AbortSignal.timeout(Math.max(1, Math.ceil(deps.sliceMs))),
  ]);
  const http = createJiraReportHttp(deps, {
    signal,
    beforeEffect: () => deps.now() < deadline && deps.beforeEffect(),
  });
  if (session.phase === "new") await initialize(session, deps, http);
  await pump(session, { http, deps, deadline, signal });
}
