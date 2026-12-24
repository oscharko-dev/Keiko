import {
  DEFAULT_ATLASSIAN_SYNC_BOUNDS,
  type JiraReportEstimateUnavailableReason,
} from "@oscharko-dev/keiko-contracts/runtime/atlassian-connectors";
import { mapWithConcurrency } from "@oscharko-dev/keiko-contracts/runtime/bounded-concurrency";
import { asRecord } from "./atlassian-sync-classify.js";
import { boardEstimationField } from "./jira-agile-planning-observations.js";
import type { JiraReportHttp } from "./jira-report-http.js";
import {
  collectJiraReportMetadataPages,
  type JiraReportFailure,
  type JiraReportRequiredFields,
} from "./jira-report-metadata.js";
import type { JiraReportRequest } from "./jira-report-session.js";
import type { JiraReportFieldCatalogEntry, JiraReportScope } from "./jira-report-types.js";

type Selection = Pick<
  JiraReportScope,
  | "estimateFieldId"
  | "estimateFieldName"
  | "estimateUnit"
  | "estimateSource"
  | "estimateUnavailableReason"
> & { readonly failure?: JiraReportFailure; readonly alternate?: JiraReportAlternateEstimate };
/** An estimate field the same search also reads, so a configured field nobody uses is not the last word. */
export interface JiraReportAlternateEstimate {
  readonly id: string;
  readonly name: string;
  readonly unit: "seconds" | "custom-field";
}
/** Jira Software's own, non-localized schema key of its Story Points field. */
export const JIRA_STORY_POINTS_SCHEMA_KEY = "com.pyxis.greenhopper.jira:jsw-story-points";

function unavailable(
  reason: JiraReportEstimateUnavailableReason,
  failure?: JiraReportFailure,
): Selection {
  return {
    estimateUnit: "unavailable",
    estimateSource: "unavailable",
    estimateUnavailableReason: reason,
    ...(failure === undefined ? {} : { failure }),
  };
}
function selected(
  field: JiraReportFieldCatalogEntry,
  source: Exclude<Selection["estimateSource"], undefined | "unavailable">,
): Selection {
  return {
    estimateFieldId: field.id,
    estimateFieldName: field.name,
    estimateSource: source,
    estimateUnit: field.id === "timeoriginalestimate" ? "seconds" : "custom-field",
  };
}
function boardId(value: unknown): string | undefined {
  const id = asRecord(value)?.id;
  const text = typeof id === "number" && Number.isSafeInteger(id) ? String(id) : id;
  return typeof text === "string" && /^[1-9]\d{0,17}$/u.test(text) ? text : undefined;
}
interface BoardFields {
  readonly fields: readonly JiraReportFieldCatalogEntry[];
  readonly failure?: JiraReportFailure;
}
async function boardConfiguration(http: JiraReportHttp, board: unknown): Promise<BoardFields> {
  const id = boardId(board);
  if (id === undefined) return { fields: [], failure: "malformed-payload" };
  const outcome = await http.getAgileRecord(`board/${id}/configuration`);
  if (!outcome.ok) return { fields: [], failure: outcome.reason };
  const estimation = boardEstimationField(outcome.body);
  if (estimation.kind === "field")
    return { fields: [{ id: estimation.fieldId, name: estimation.displayName }] };
  return estimation.kind === "none" ? { fields: [] } : { fields: [], failure: "malformed-payload" };
}
async function boardFields(http: JiraReportHttp, project: string): Promise<BoardFields> {
  const boards: unknown[] = [];
  const reason = await collectJiraReportMetadataPages(
    { getRecord: http.getAgileRecord },
    `board?projectKeyOrId=${encodeURIComponent(project)}`,
    0,
    boards,
    DEFAULT_ATLASSIAN_SYNC_BOUNDS.maxItems,
  );
  if (reason !== undefined) return { fields: [], failure: reason };
  const observed = await mapWithConcurrency(
    boards,
    DEFAULT_ATLASSIAN_SYNC_BOUNDS.maxConcurrency,
    (board) => boardConfiguration(http, board),
  );
  const failure = observed.find((item) => item.failure !== undefined)?.failure;
  return {
    fields: observed.flatMap((item) => item.fields),
    ...(failure === undefined ? {} : { failure }),
  };
}
function unique(
  fields: readonly JiraReportFieldCatalogEntry[],
): readonly JiraReportFieldCatalogEntry[] {
  return [...new Map(fields.map((field) => [field.id, field])).values()];
}
function timeTracking(): Selection {
  return selected({ id: "timeoriginalestimate", name: "Original time estimate" }, "time-tracking");
}
function fromScreens(required: JiraReportRequiredFields, boards: BoardFields): Selection {
  if (required.state !== "applied") return unavailable("metadata-unavailable");
  const fields = unique(required.estimateFields ?? []).filter(
    (field) => field.schemaKey === JIRA_STORY_POINTS_SCHEMA_KEY,
  );
  const first = fields.length === 1 ? fields[0] : undefined;
  if (first !== undefined) return selected(first, "project-screen");
  if (required.timeTracking === true) return timeTracking();
  if (fields.length > 1) return unavailable("ambiguous-field");
  return unavailable(
    boards.failure === undefined || boards.failure === "not-found"
      ? "field-not-found"
      : "metadata-unavailable",
  );
}
function onScreens(
  field: JiraReportFieldCatalogEntry,
  required: JiraReportRequiredFields,
): boolean {
  if (field.id === "timeoriginalestimate") return required.timeTracking === true;
  return (required.estimateFields ?? []).some((candidate) => candidate.id === field.id);
}
function fromBoards(boards: BoardFields, required: JiraReportRequiredFields): Selection {
  const fields = unique(boards.fields).filter((field) => onScreens(field, required));
  const first = boards.failure === undefined && fields.length === 1 ? fields[0] : undefined;
  return first === undefined
    ? fromScreens(required, boards)
    : selected(first, "board-configuration");
}

const TIME_ESTIMATE: JiraReportAlternateEstimate = {
  id: "timeoriginalestimate",
  name: "Original time estimate",
  unit: "seconds",
};
/**
 * The other estimate field the same search reads: native time tracking beside a custom field, and
 * the project's unique Story Points field beside time tracking. Never a second request per issue.
 */
function alternateFor(
  chosen: Selection,
  required: JiraReportRequiredFields,
): JiraReportAlternateEstimate | undefined {
  if (chosen.estimateFieldId === undefined) return undefined;
  if (chosen.estimateFieldId !== TIME_ESTIMATE.id) return TIME_ESTIMATE;
  const fields = unique(required.estimateFields ?? []).filter(
    (field) => field.schemaKey === JIRA_STORY_POINTS_SCHEMA_KEY,
  );
  const only = fields.length === 1 ? fields[0] : undefined;
  return only === undefined ? undefined : { id: only.id, name: only.name, unit: "custom-field" };
}
/** A sprint history counts in its board's own field; nothing where the board estimates in none. */
async function namedBoardEstimate(
  http: JiraReportHttp,
  board: string | undefined,
): Promise<Selection | undefined> {
  if (board === undefined) return undefined;
  const read = await boardConfiguration(http, { id: Number(board) });
  const field = read.fields[0];
  if (field !== undefined) return selected(field, "board-configuration");
  if (read.failure === undefined) return undefined;
  return unavailable(
    "metadata-unavailable",
    read.failure === "cancelled" || read.failure === "effect-denied" ? read.failure : undefined,
  );
}
async function chosenEstimate(
  http: JiraReportHttp,
  request: JiraReportRequest,
  required: JiraReportRequiredFields,
  catalog: readonly JiraReportFieldCatalogEntry[] | undefined,
): Promise<Selection> {
  const explicit = request.estimateFieldId;
  if (explicit !== undefined)
    return selected(
      { id: explicit, name: catalog?.find((item) => item.id === explicit)?.name ?? explicit },
      "explicit-field",
    );
  const named = await namedBoardEstimate(http, request.sprintBoardId);
  if (named !== undefined) return named;
  if (request.projectKey === undefined) return timeTracking();
  const boards = await boardFields(http, request.projectKey);
  if (boards.failure === "cancelled" || boards.failure === "effect-denied")
    return unavailable("metadata-unavailable", boards.failure);
  if (boards.failure === "bounds-exceeded") return unavailable("metadata-unavailable");
  return fromBoards(boards, required);
}

/** The name the instance itself returns for a field id, in the instance's language. */
function instanceName(
  catalog: readonly JiraReportFieldCatalogEntry[] | undefined,
  id: string,
): string | undefined {
  const name = catalog?.find((field) => field.id === id)?.name.trim();
  return name === undefined || name.length === 0 || name === id ? undefined : name;
}
/**
 * How the report names an estimate field. A name the instance already gave for it (the board's
 * display name, a screen's name) stays. Otherwise the instance's own name for that field id from its
 * field list, in its language, because a person recognises Jira's names and not ours. Only when the
 * instance gives none: the native time estimate gets our English label with the field id beside it,
 * so the label never passes for Jira's.
 */
function fieldName(
  catalog: readonly JiraReportFieldCatalogEntry[] | undefined,
  id: string,
  known: string,
): string {
  if (known !== id && known !== TIME_ESTIMATE.name) return known;
  const own = instanceName(catalog, id);
  if (own !== undefined) return own;
  return id === TIME_ESTIMATE.id ? `${TIME_ESTIMATE.name} (${id})` : known;
}

/** One report-owned decision: explicit field, project board configuration, then project screens. */
export async function resolveJiraReportEstimate(
  http: JiraReportHttp,
  request: JiraReportRequest,
  required: JiraReportRequiredFields,
  catalog: readonly JiraReportFieldCatalogEntry[] | undefined,
): Promise<Selection> {
  const chosen = await chosenEstimate(http, request, required, catalog);
  const alternate = alternateFor(chosen, required);
  const id = chosen.estimateFieldId;
  const named: Selection =
    id === undefined
      ? chosen
      : { ...chosen, estimateFieldName: fieldName(catalog, id, chosen.estimateFieldName ?? id) };
  return alternate === undefined
    ? named
    : {
        ...named,
        alternate: { ...alternate, name: fieldName(catalog, alternate.id, alternate.name) },
      };
}

/**
 * The issue types whose create screen lacks the estimate field although the project offers it on
 * another type's: a hit of such a type that omits the field is an unestimated issue of a type that
 * has no estimate, not a field Jira withheld; the report shows the type as not carrying it. Nothing
 * is listed unless the whole metadata read succeeded, and a field no screen lists names no type:
 * what an omission means there is for the delivery probe to say.
 */
export function jiraReportEstimateNotApplicableTypes(
  required: JiraReportRequiredFields,
  fieldId: string | undefined,
): ReadonlySet<string> {
  const screens = [...(required.estimateByType ?? [])];
  if (
    fieldId === undefined ||
    required.state !== "applied" ||
    !screens.some(([, ids]) => ids.includes(fieldId))
  )
    return new Set();
  return new Set(screens.filter(([, ids]) => !ids.includes(fieldId)).map(([typeId]) => typeId));
}

/** What the create screens say about the estimate field, for hits that leave it out. */
export interface JiraReportEstimateScreens {
  /** The metadata read failed or was partial: nothing can say why a hit omits the field. */
  readonly failed: boolean;
  /** The issue types whose create screen lists the field. */
  readonly types: ReadonlySet<string>;
}

export function jiraReportEstimateScreens(
  required: JiraReportRequiredFields,
  fieldId: string | undefined,
): JiraReportEstimateScreens {
  const listing = [...(required.estimateByType ?? [])].filter(([, ids]) =>
    (ids as readonly (string | undefined)[]).includes(fieldId),
  );
  return { failed: required.reason !== undefined, types: new Set(listing.map(([id]) => id)) };
}
