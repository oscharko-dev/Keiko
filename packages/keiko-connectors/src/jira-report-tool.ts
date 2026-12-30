import {
  JIRA_REPORT_READ_SLICE_MS,
  JIRA_REPORT_REQUIREMENT_ID_MAX,
  type JiraReportFailureReason,
  type JiraReportIncompleteReason,
  type JiraReportStatus,
  type JiraReportEstimateSource,
  type JiraReportEstimateUnavailableReason,
} from "@oscharko-dev/keiko-contracts/runtime/atlassian-connectors";
import type { CatalogJsonObject } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import type {
  ManagedMcpInvocationContext,
  ManagedMcpToolResult,
} from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import {
  invalidJiraReportArguments,
  isJiraReportRequirementId,
  parseJiraReportArgs,
  type JiraReportArgs,
  type JiraReportPage,
} from "./jira-report-args.js";
import {
  JIRA_REPORT_EXPORTS_VIEW,
  jiraReportProgressView,
  jiraReportIdentity,
  jiraReportSectionPage,
  jiraReportState,
  jiraReportSummary,
} from "./jira-report-result.js";
import { compareCodePoints } from "./jira-report-order.js";
import { advanceJiraReportSession } from "./jira-report-read.js";
import {
  jiraReportHierarchyOf,
  JIRA_REPORT_SESSION_MAX_BYTES,
  type JiraReportReadDeps,
  type JiraReportRequest,
  type JiraReportSession,
} from "./jira-report-session.js";
import type { JiraReportStore } from "./jira-report-store.js";
import { createJiraReportTemplateChecker } from "./jira-report-template-checker.js";
import type { JiraReport, JiraReportCheckerPort } from "./jira-report-types.js";
import { canonicalise, sha256Hex } from "@oscharko-dev/keiko-security";
import { jiraReadFailure } from "./jira-managed-metadata.js";
import type { JiraManagedConnection } from "./jira-managed-connection.js";

export type JiraReportRefusal =
  | "invalid-input"
  | "unsupported-deployment"
  | "report-not-found"
  | "report-busy"
  | "connection-changed"
  | "requirements-unavailable";

/** Body-free facts about one call of the tool; the composing server maps them to its log. */
export interface JiraReportActivity {
  readonly phase: "read" | "section" | "refused";
  readonly status?: JiraReportStatus;
  readonly reason?: JiraReportIncompleteReason;
  readonly failure?: JiraReportFailureReason;
  readonly refusal?: JiraReportRefusal;
  readonly scopeKind: "project" | "jql" | "project-jql" | "epic" | "sprint" | "report";
  readonly continued: boolean;
  readonly issuesRead: number;
  readonly issuesTotal?: number;
  readonly pageCount: number;
  readonly issuesWithDeviations: number;
  readonly deviationCount: number;
  readonly ruleIds: readonly string[];
  readonly requirementCount: number;
  /** How the parent relation was found; absent until the instance's metadata has been read. */
  readonly hierarchy?: JiraReport["hierarchy"];
  readonly estimateSource?: JiraReportEstimateSource;
  /** The time tracking setting could not be read, so the figures are in hours. */
  readonly workingHoursUnread?: true;
  /** How often Jira was asked whether it delivers the estimate field at all. */
  readonly estimateProbeCount?: number;
  readonly estimateUnavailableReason?: JiraReportEstimateUnavailableReason;
  /** A finished sprint history: the sprints stated, and tickets whose history came only in part. */
  readonly sprintCount?: number;
  readonly partialHistoryCount?: number;
  /** How many arguments a refused call named wrongly; never their values. */
  readonly invalidArgumentCount?: number;
  /** The section page a call returned: its entries, the section's size, and a byte-fit cut. */
  readonly sectionPage?: JiraReportSectionPageActivity;
  readonly durationMs: number;
}

export interface JiraReportSectionPageActivity {
  readonly itemCount: number;
  readonly total: number;
  readonly byteFitted: boolean;
}

/**
 * The requirement identifiers of the Knowledge Pods attached to the Chat, listed by Keiko. A
 * refusal carries a sentence in plain words that tells the model what to do instead.
 */
export type JiraReportRequirementIds =
  | {
      readonly ok: true;
      readonly ids: readonly string[];
      /**
       * Readable names of the identifiers Keiko derived for statements without one, so an
       * uncovered `DRV-` handle can be read as what it is. Keiko lists them; a model never names them.
       */
      readonly labels?: Readonly<Record<string, string>> | undefined;
    }
  | { readonly ok: false; readonly message: string };

export interface JiraReportToolDeps<Context extends ManagedMcpInvocationContext> {
  readonly store: JiraReportStore;
  /** Binds a report to the Chat and authority that started it. */
  readonly owner: (context: Context) => string;
  /** Trusted lifetime shared by calls of one Chat turn or Workbench run. */
  readonly commentScope?: ((context: Context) => object) | undefined;
  /** Server-side Chat request, never supplied by a tool call. */
  readonly commentRequest?: ((context: Context) => string | undefined) | undefined;
  /** An explicit checker wins; otherwise the connection's template source feeds the check. */
  readonly checker?: JiraReportCheckerPort | undefined;
  /** Lists the Chat's requirement ids for `requirementsFromPods`; absent where no Pod can exist. */
  readonly requirements?: ((context: Context) => JiraReportRequirementIds) | undefined;
  readonly activity?: ((activity: JiraReportActivity, context: Context) => void) | undefined;
  readonly now?: (() => number) | undefined;
  readonly sliceMs?: number | undefined;
  readonly memoryBudgetBytes?: number | undefined;
  readonly sleep?: ((ms: number) => Promise<void>) | undefined;
}

/** The Jira instance and credential a report was started with; never the credential itself. */
export function connectionFingerprint(
  connection: Pick<JiraManagedConnection, "baseUrl" | "identity">,
): string {
  return sha256Hex(
    canonicalise({ baseUrl: connection.baseUrl, identity: connection.identity ?? "" }),
  );
}
function scopeKind(session: JiraReportSession): JiraReportActivity["scopeKind"] {
  const { projectKey, jql, epicKey, sprintBoardId } = session.request;
  if (sprintBoardId !== undefined) return "sprint";
  if (epicKey !== undefined) return "epic";
  if (projectKey !== undefined && jql !== undefined) return "project-jql";
  return projectKey === undefined ? "jql" : "project";
}
function totalOf(session: JiraReportSession): number | undefined {
  return session.report?.completeness.issuesTotal ?? session.total;
}
function estimateEvidence(session: JiraReportSession): Partial<JiraReportActivity> {
  return {
    ...(session.scope.workingHoursUnread === true ? { workingHoursUnread: true } : {}),
    ...(session.estimateProbeCount === 0 ? {} : { estimateProbeCount: session.estimateProbeCount }),
  };
}
function optionalActivity(session: JiraReportSession): Partial<JiraReportActivity> {
  const total = totalOf(session);
  return {
    ...(session.incomplete === undefined ? {} : { reason: session.incomplete }),
    ...(session.incomplete === undefined || session.failure === undefined
      ? {}
      : { failure: session.failure }),
    ...(total === undefined ? {} : { issuesTotal: total }),
    estimateSource: (session.report?.scope ?? session.scope).estimateSource ?? "unavailable",
    ...(session.scope.estimateUnavailableReason === undefined
      ? {}
      : { estimateUnavailableReason: session.scope.estimateUnavailableReason }),
    ...estimateEvidence(session),
  };
}
function hierarchyActivity(session: JiraReportSession): Pick<JiraReportActivity, "hierarchy"> {
  if (session.report !== undefined) return { hierarchy: session.report.hierarchy };
  return session.hierarchy === undefined ? {} : { hierarchy: jiraReportHierarchyOf(session) };
}
function sprintActivity(
  session: JiraReportSession,
): Pick<JiraReportActivity, "sprintCount" | "partialHistoryCount"> {
  const series = session.report?.sprints;
  return series === undefined
    ? {}
    : { sprintCount: series.sprints.length, partialHistoryCount: series.partialHistories };
}
function sessionActivity(
  session: JiraReportSession,
  base: Pick<JiraReportActivity, "phase" | "continued" | "durationMs">,
): JiraReportActivity {
  const compliance = session.report?.compliance;
  return {
    ...base,
    ...optionalActivity(session),
    status: jiraReportState(session),
    scopeKind: scopeKind(session),
    issuesRead: session.report?.completeness.issuesRead ?? session.issues.size,
    pageCount: session.pageCount,
    issuesWithDeviations: compliance?.issuesWithDeviations ?? 0,
    deviationCount: compliance?.deviationCount ?? 0,
    ruleIds: compliance?.byRule.map((item) => item.ruleId) ?? [],
    requirementCount: session.request.requirementIds.length,
    ...hierarchyActivity(session),
    ...sprintActivity(session),
  };
}
function refuse<Context extends ManagedMcpInvocationContext>(
  deps: JiraReportToolDeps<Context>,
  context: Context,
  refusal: JiraReportRefusal,
  startedAt: number,
  invalidArguments?: readonly string[],
  message?: string,
): ManagedMcpToolResult {
  deps.activity?.(
    {
      phase: "refused",
      refusal,
      ...(invalidArguments === undefined ? {} : { invalidArgumentCount: invalidArguments.length }),
      scopeKind: "report",
      continued: false,
      issuesRead: 0,
      pageCount: 0,
      issuesWithDeviations: 0,
      deviationCount: 0,
      ruleIds: [],
      requirementCount: 0,
      durationMs: (deps.now ?? Date.now)() - startedAt,
    },
    context,
  );
  const failure = jiraReadFailure(refusal);
  return {
    ...failure,
    data: {
      ...failure.data,
      ...(invalidArguments === undefined || invalidArguments.length === 0
        ? {}
        : { invalidArguments: [...invalidArguments] }),
      ...(message === undefined ? {} : { message }),
    },
  };
}

/**
 * Where the text for a Jira comment is (S13 of epic #4173): asked to post the comment the report
 * computed, a model posted the summary's figures, which name no report digest. The pointer sits in
 * the result the model reads, not only in the tool description.
 */
const COMMENT_POINTER = Object.freeze({
  section: "comment",
  use: "To post this report as a Jira comment, get this section with reportId and post its text verbatim; figures are not the comment.",
});

function readView(session: JiraReportSession, elapsedMs: number): ManagedMcpToolResult {
  const status = jiraReportState(session);
  const data: Record<string, CatalogJsonObject[keyof CatalogJsonObject]> = {
    outcome: "succeeded",
    status,
    reportId: session.id,
    progress: jiraReportProgressView(session, elapsedMs),
    exports: [...JIRA_REPORT_EXPORTS_VIEW],
  };
  if (session.report !== undefined) data.report = jiraReportSummary(session.report);
  if (status === "complete") data.comment = { ...COMMENT_POINTER };
  if (status === "reading") {
    data.nextStartAt = session.startAt;
    if (session.failure !== undefined) data.lastFailure = session.failure;
  }
  return { data };
}
function sectionPageActivity(
  section: CatalogJsonObject,
  args: JiraReportPage,
): JiraReportSectionPageActivity | undefined {
  const { items, total } = section;
  if (!Array.isArray(items) || typeof total !== "number") return undefined;
  const requested = Math.min(args.maxResults, Math.max(0, total - args.startAt));
  return { itemCount: items.length, total, byteFitted: items.length < requested };
}
function sectionView(
  session: JiraReportSession,
  section: CatalogJsonObject | undefined,
  elapsedMs: number,
): ManagedMcpToolResult {
  const { report } = session;
  if (report === undefined || section === undefined) return readView(session, elapsedMs);
  return {
    data: {
      outcome: "succeeded",
      status: jiraReportState(session),
      reportId: session.id,
      // The envelope the report card reads: a page without it hides the status and the exports.
      progress: jiraReportProgressView(session, elapsedMs),
      exports: [...JIRA_REPORT_EXPORTS_VIEW],
      report: jiraReportIdentity(report),
      section,
      ...(typeof section.nextStartAt === "number" ? { nextStartAt: section.nextStartAt } : {}),
    },
  };
}

async function advance<Context extends ManagedMcpInvocationContext>(
  session: JiraReportSession,
  context: Context,
  connection: JiraManagedConnection,
  deps: JiraReportToolDeps<Context>,
  now: () => number,
): Promise<void> {
  const readDeps: JiraReportReadDeps = {
    baseUrl: connection.baseUrl,
    http: connection.http,
    signal: context.signal,
    beforeEffect: context.beforeEffect,
    now,
    sliceMs: deps.sliceMs ?? JIRA_REPORT_READ_SLICE_MS,
    memoryBudgetBytes: Math.min(
      deps.memoryBudgetBytes ?? JIRA_REPORT_SESSION_MAX_BYTES,
      JIRA_REPORT_SESSION_MAX_BYTES,
    ),
    checker:
      deps.checker ??
      (connection.issueTemplates === undefined
        ? undefined
        : createJiraReportTemplateChecker(connection.issueTemplates)),
    sleep: deps.sleep,
  };
  session.busy = true;
  try {
    if (session.phase !== "finished") await advanceJiraReportSession(session, readDeps);
  } finally {
    session.busy = false;
    session.lastUsedAt = now();
    deps.store.settle();
  }
}

async function runSession<Context extends ManagedMcpInvocationContext>(
  session: JiraReportSession,
  args: JiraReportArgs,
  context: Context,
  connection: JiraManagedConnection,
  deps: JiraReportToolDeps<Context>,
): Promise<ManagedMcpToolResult> {
  const now = deps.now ?? Date.now;
  const startedAt = now();
  await advance(session, context, connection, deps, now);
  // A new report that names a section returns that page once it is complete in this call.
  const section =
    args.section === "summary" || session.report === undefined
      ? undefined
      : jiraReportSectionPage(session.report, args.section, args.startAt, args.maxResults);
  const page = section === undefined ? undefined : sectionPageActivity(section, args);
  deps.activity?.(
    {
      ...sessionActivity(session, {
        phase: section === undefined ? "read" : "section",
        continued: args.kind === "continue",
        durationMs: now() - startedAt,
      }),
      ...(page === undefined ? {} : { sectionPage: page }),
    },
    context,
  );
  return section === undefined
    ? readView(session, now() - session.startedAt)
    : sectionView(session, section, now() - session.startedAt);
}

type NewArgs = Extract<JiraReportArgs, { readonly kind: "new" }>;
const REQUIREMENTS_UNAVAILABLE =
  "Keiko cannot list the requirements of this Chat. Pass requirementIds yourself.";

/** The request with the Pods' requirement ids merged into the ones the model named. */
function withPodRequirements<Context extends ManagedMcpInvocationContext>(
  args: NewArgs,
  context: Context,
  deps: JiraReportToolDeps<Context>,
):
  | { readonly ok: true; readonly request: JiraReportRequest }
  | { readonly ok: false; readonly message: string } {
  if (!args.requirementsFromPods) return { ok: true, request: args.request };
  const listed = deps.requirements?.(context) ?? { ok: false, message: REQUIREMENTS_UNAVAILABLE };
  if (!listed.ok) return listed;
  const valid = listed.ids.filter((id) => isJiraReportRequirementId(id));
  const ids = [...new Set([...args.request.requirementIds, ...valid])].sort(compareCodePoints);
  return ids.length <= JIRA_REPORT_REQUIREMENT_ID_MAX
    ? {
        ok: true,
        request: {
          ...args.request,
          requirementIds: ids,
          ...(listed.labels === undefined ? {} : { requirementLabels: listed.labels }),
        },
      }
    : { ok: false, message: REQUIREMENTS_UNAVAILABLE };
}

function resumed(
  args: JiraReportArgs,
  store: JiraReportStore,
  owner: string,
): JiraReportSession | undefined {
  return args.kind === "continue" ? store.get(args.reportId, owner) : undefined;
}

/** The session when this call may use it, otherwise the refusal that says why not. */
function admission(
  session: JiraReportSession | undefined,
  fingerprint: string,
): JiraReportSession | JiraReportRefusal {
  if (session === undefined) return "report-not-found";
  if (session.fingerprint !== fingerprint) return "connection-changed";
  return session.busy ? "report-busy" : session;
}

const CONTINUATION_HINT =
  "A call that names a reportId takes reportId, section, startAt and maxResults. A repeated projectKey, jql or epicKey must equal the report's own scope and a different one is refused: leave the scope out.";
const CONTINUATION_SCOPE: ReadonlySet<string> = new Set(["projectKey", "jql", "epicKey"]);
/** A scope repeated beside a reportId is the one mistake a model can fix without asking anyone. */
function continuationHint(
  rawArgs: CatalogJsonObject,
  invalid: readonly string[],
): string | undefined {
  return rawArgs.reportId !== undefined && invalid.some((name) => CONTINUATION_SCOPE.has(name))
    ? CONTINUATION_HINT
    : undefined;
}
/**
 * The scope arguments of a continuation that differ from the scope the report was computed for. A
 * continuation can never change a report's scope: a repeat is accepted only when each argument
 * equals what the report was started with, character for character, and a scope the report did
 * not have is a difference too.
 */
function scopeDifferences(args: JiraReportArgs, session: JiraReportSession): readonly string[] {
  if (args.kind !== "continue") return [];
  const given: Readonly<Record<string, string | undefined>> = session.request.given ?? {};
  return Object.entries(args.scope)
    .filter(([key, value]) => given[key] !== value)
    .map(([key]) => key)
    .sort(compareCodePoints);
}

function reportCommentScope<Context extends ManagedMcpInvocationContext>(
  deps: JiraReportToolDeps<Context>,
  context: Context,
): object {
  return deps.commentScope?.(context) ?? context.signal;
}

// An expired session must still stop a write. Retain only the id until the turn ends.
const REPORT_FOR_COMMENT = new WeakMap<object, string>();

export function reportForComment<Context extends ManagedMcpInvocationContext>(
  deps: JiraReportToolDeps<Context>,
  context: Context,
): string | undefined {
  return REPORT_FOR_COMMENT.get(reportCommentScope(deps, context));
}

/** `jira.report`: start a report, resume one that is still reading, or page a finished one. */
export async function executeJiraReportTool<Context extends ManagedMcpInvocationContext>(
  rawArgs: CatalogJsonObject,
  context: Context,
  connection: JiraManagedConnection,
  deps: JiraReportToolDeps<Context>,
): Promise<ManagedMcpToolResult> {
  const startedAt = (deps.now ?? Date.now)();
  const args = parseJiraReportArgs(rawArgs);
  if (args === undefined) {
    const invalid = invalidJiraReportArguments(rawArgs);
    return refuse(
      deps,
      context,
      "invalid-input",
      startedAt,
      invalid,
      continuationHint(rawArgs, invalid),
    );
  }
  if (connection.deployment !== "data-center")
    return refuse(deps, context, "unsupported-deployment", startedAt);
  const owner = deps.owner(context);
  const fingerprint = connectionFingerprint(connection);
  const request = args.kind === "new" ? withPodRequirements(args, context, deps) : undefined;
  if (request?.ok === false)
    return refuse(deps, context, "requirements-unavailable", startedAt, undefined, request.message);
  const admitted = admission(
    request === undefined
      ? resumed(args, deps.store, owner)
      : deps.store.start(owner, request.request, fingerprint),
    fingerprint,
  );
  if (typeof admitted === "string") return refuse(deps, context, admitted, startedAt);
  const different = scopeDifferences(args, admitted);
  if (different.length > 0)
    return refuse(deps, context, "invalid-input", startedAt, different, CONTINUATION_HINT);
  REPORT_FOR_COMMENT.set(reportCommentScope(deps, context), admitted.id);
  return runSession(admitted, args, context, connection, deps);
}
