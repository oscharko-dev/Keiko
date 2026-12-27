import { exportJiraReport, jiraReportSpreadsheetCsv } from "@oscharko-dev/keiko-connectors";
import {
  JIRA_REPORT_EXPORT_FORMATS,
  JIRA_REPORT_ID_PATTERN,
  type JiraReportExportFormat,
  type JiraReportExportResponse,
} from "@oscharko-dev/keiko-contracts/runtime/atlassian-connectors";
import type { UiHandlerDeps } from "../deps.js";
import { correlationIdOrUnknown } from "../correlation.js";
import { errorBody } from "../route-error.js";
import type { RouteContext, HumanRouteTableEntry, RouteResult } from "../routes.js";
import { recordJiraReportActivity } from "./jiraReportActivity.js";

const REPORT_ID = new RegExp(JIRA_REPORT_ID_PATTERN, "u");
const CHAT_ID = /^[A-Za-z0-9._-]{1,128}$/u;

function formatOf(value: string | null): JiraReportExportFormat | undefined {
  return JIRA_REPORT_EXPORT_FORMATS.find((format) => format === value);
}
function refused(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  refusal: "invalid-format" | "export-unavailable",
  startedAt: number,
): RouteResult {
  recordJiraReportActivity(deps.activityLog, correlationIdOrUnknown(ctx.correlationId), {
    phase: "export",
    refusal,
    durationMs: Date.now() - startedAt,
  });
  return refusal === "invalid-format"
    ? {
        status: 400,
        body: errorBody("INVALID_REQUEST", "Invalid report export.", ctx.correlationId),
      }
    : {
        status: 404,
        body: errorBody(
          "JIRA_REPORT_UNAVAILABLE",
          "The Jira report is not available. Run it again to export it.",
          ctx.correlationId,
        ),
      };
}

function reportFile(
  deps: UiHandlerDeps,
  reportId: string,
  chatId: string,
  format: JiraReportExportFormat,
): { readonly file: JiraReportExportResponse; readonly source: "memory" | "retained" } | undefined {
  if (deps.store.findChatById(chatId) === undefined) return undefined;
  const retained = deps.store.jiraReportExports?.read(reportId, chatId, format);
  if (retained !== undefined) return { file: retained, source: "retained" };
  const report = deps.jiraReportStore?.peek(reportId, chatId)?.report;
  return report === undefined
    ? undefined
    : { file: exportJiraReport(report, format), source: "memory" };
}

/** A German spreadsheet reads semicolons and a decimal comma; every other locale keeps RFC 4180. */
function forLocale(
  file: JiraReportExportResponse,
  locale: string | null,
): JiraReportExportResponse {
  if (file.format !== "csv" || locale !== "de") return file;
  const content = jiraReportSpreadsheetCsv(file.content);
  return { ...file, content, byteCount: Buffer.byteLength(content) };
}

/**
 * The user-controlled local export of a finished Jira report (#4181): the server renders the stored,
 * computed report as Markdown or CSV and the browser saves the file. A model's prose is never the
 * source, nothing is uploaded and the report stays bound to the Chat that started it.
 */
export function exportJiraReportRoute(ctx: RouteContext, deps: UiHandlerDeps): RouteResult {
  const startedAt = Date.now();
  const format = formatOf(ctx.url.searchParams.get("format"));
  const reportId = ctx.params.reportId ?? "";
  const chatId = ctx.url.searchParams.get("chatId") ?? "";
  if (format === undefined || !REPORT_ID.test(reportId) || !CHAT_ID.test(chatId))
    return refused(ctx, deps, "invalid-format", startedAt);
  const exported = reportFile(deps, reportId, chatId, format);
  if (exported === undefined) return refused(ctx, deps, "export-unavailable", startedAt);
  const { source } = exported;
  const file = forLocale(exported.file, ctx.url.searchParams.get("locale"));
  recordJiraReportActivity(deps.activityLog, correlationIdOrUnknown(ctx.correlationId), {
    phase: "export",
    format,
    byteCount: file.byteCount,
    exportSource: source,
    durationMs: Date.now() - startedAt,
  });
  return { status: 200, body: file, headers: { "Cache-Control": "no-store" } };
}

export const JIRA_REPORT_ROUTE_GROUP: readonly HumanRouteTableEntry[] = [
  {
    method: "GET",
    pattern: "/api/atlassian-connectors/jira-reports/:reportId/export",
    handler: exportJiraReportRoute,
  },
];
